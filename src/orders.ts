import { ORDERS, ZERO, encodeCall, parseAddress } from './abi.ts';
import { symbolField, type Book, type Chain, type Market } from './chain.ts';
import { ToolError } from './errors.ts';
import { marginUp, notionalUp, parseSize, priceToUsd, ratio, toHex, usdToChainPrice, weiToMrsn } from './units.ts';

export type Check = { check: string; result: 'ok' | 'warning' | 'failed' | 'not_checked'; detail: string };
export type Tif = 'gtc' | 'ioc' | 'fok';
export type OrderInput = {
  from: string;
  market: string | number;
  side: 'buy' | 'sell';
  price_usd: string | number;
  size: string | number;
  time_in_force?: Tif;
  post_only?: boolean;
};
export type UnsignedTx = {
  to: string;
  data: string;
  value: '0x0';
  chainId: number;
  gas: string;
  maxFeePerGas: string;
  maxPriorityFeePerGas: '0x0';
};
export type Prepared = {
  ready: boolean;
  summary: string;
  worst_case: string;
  checks: Check[];
  transaction?: UnsignedTx;
  [k: string]: unknown;
};

const TIF_CODE: Record<Tif, number> = { gtc: 0, ioc: 1, fok: 2 };
/** A limit this far on the paying side of the mark is refused by this kit; it is almost always a unit mistake. */
export const FAR_PRICE_PCT = 10;
/** Used when the chain cannot give a gas figure. Order book calls cost the same whatever they match. */
const GAS_FALLBACK = 120_000n;
/** Longest permission the chain accepts for a trading key. */
export const MAX_GRANT_BLOCKS = 3_900_000;

const ok = (check: string, detail: string): Check => ({ check, result: 'ok', detail });
const warn = (check: string, detail: string): Check => ({ check, result: 'warning', detail });
const fail = (check: string, detail: string): Check => ({ check, result: 'failed', detail });

/** Dynamic-fee transaction with no tip (the network has none) and room for two doublings of the base fee. */
async function unsigned(chain: Chain, data: string, gas: bigint): Promise<UnsignedTx> {
  const p = await chain.protocol();
  const base = p.baseFeeWei > p.minBaseFeeWei ? p.baseFeeWei : p.minBaseFeeWei;
  return {
    to: ORDERS,
    data,
    value: '0x0',
    chainId: await chain.chainId(),
    gas: toHex((gas * 13n) / 10n),
    maxFeePerGas: toHex(base * 4n || 4_000_000_000n),
    maxPriorityFeePerGas: '0x0',
  };
}

const maxFee = (tx: UnsignedTx) => BigInt(tx.gas) * BigInt(tx.maxFeePerGas);

async function gasCheck(chain: Chain, from: string, tx: UnsignedTx): Promise<Check> {
  const balance = await chain.balance(from);
  const need = maxFee(tx);
  return balance >= need
    ? ok('network fee', `${from} holds ${weiToMrsn(balance)} MRSN; this costs at most ${weiToMrsn(need, 9)} MRSN`)
    : fail('network fee', `${from} holds ${weiToMrsn(balance, 9)} MRSN and needs ${weiToMrsn(need, 9)} MRSN for the network fee`);
}

const cap = (loss: bigint, collateral: bigint) =>
  loss < collateral ? `${loss} MRSN` : `all ${collateral} MRSN of collateral`;

/** What the order would do to the book right now. */
export function estimateFill(book: Book, side: 'buy' | 'sell', price: bigint, size: bigint) {
  const levels = (side === 'buy' ? book.asks : book.bids).filter((l) => (side === 'buy' ? l.price <= price : l.price >= price));
  let left = size;
  let cost = 0n;
  for (const l of levels) {
    const take = l.size < left ? l.size : left;
    cost += take * l.price;
    left -= take;
    if (left === 0n) break;
  }
  return { filled: size - left, cost, left };
}

/** `exposure` is what the owner's limit is held against: a sell can fill above its limit price, so it counts at the mark if that is higher. */
export type OrderPlan = Prepared & { notional: bigint; exposure: bigint; market: Market; owner: string };

/** Check an order from every side and build the call. Nothing is signed or sent. */
export async function prepareOrder(chain: Chain, input: OrderInput): Promise<OrderPlan> {
  await chain.chainId();
  const from = parseAddress(input.from, 'from');
  const market = await chain.market(input.market);
  const tif = input.time_in_force ?? 'gtc';
  const postOnly = input.post_only ?? false;
  if (postOnly && tif !== 'gtc') throw new ToolError('post_only needs time_in_force gtc');
  const price = usdToChainPrice(input.price_usd, market.priceScale, market.tick);
  const size = parseSize(input.size, market.lot);
  const buy = input.side === 'buy';

  const [protocol, book, grant] = await Promise.all([chain.protocol(), chain.book(market.id), chain.agentOf(from)]);
  const owner = grant?.owner ?? from;
  const account = await chain.account(owner);
  const now = await chain.valued(account);

  const notional = notionalUp(price, size, market.priceScale);
  const exposure = !buy && market.mark > price ? notionalUp(market.mark, size, market.priceScale) : notional;
  const margin = marginUp(notional, protocol.initialMarginBps);
  const usd = (p: bigint) => ratio(p, BigInt(market.priceScale));
  const checks: Check[] = [ok('market', `market ${market.id} exists`), ok('units', `chain price ${price}, size ${size}`)];

  if (market.halted) checks.push(fail('market open', 'this market is halted'));
  if (!market.listed) checks.push(warn('listed market', 'created by a user and not shown in the trading terminal'));

  if (market.mark === 0n) {
    checks.push(warn('price against the mark', 'this market has no mark price yet, so the price cannot be compared'));
  } else {
    const off = (Number(price - market.mark) / Number(market.mark)) * 100;
    const paying = buy ? off : -off;
    const text = `limit ${usd(price)} is ${Math.abs(off).toFixed(2)}% ${off >= 0 ? 'above' : 'below'} the mark ${usd(market.mark)}`;
    if (paying > FAR_PRICE_PCT) checks.push(fail('price against the mark', `${text}. This server refuses a limit more than ${FAR_PRICE_PCT}% on the paying side: check the units`));
    else if (paying > 2) checks.push(warn('price against the mark', `${text}: you may pay more than the market price`));
    else if (paying < -20) checks.push(warn('price against the mark', `${text}: it is unlikely to fill`));
    else checks.push(ok('price against the mark', text));
  }

  const held = account.positions.find((p) => p.marketId === market.id)?.size ?? 0n;
  const reduces = buy ? held < 0n && size <= -held : held > 0n && size <= held;
  if (BigInt(now.collateral_mrsn) < margin) {
    // An order that only makes a position smaller is left to the trial run below.
    checks.push((reduces ? warn : fail)('collateral', `the account has ${now.collateral_mrsn} MRSN of collateral; this order needs at least ${margin} MRSN (${protocol.initialMarginBps / 100}% of ${notional})`));
  } else {
    const after = reduces ? null : (now.positions_value_mrsn + Number(notional)) / Math.max(now.equity_mrsn, 1);
    const text = `the account has ${now.collateral_mrsn} MRSN of collateral; this order needs ${margin} MRSN`;
    if (after !== null && after > 10_000 / protocol.initialMarginBps) {
      checks.push(warn('collateral', `${text}, but with it all positions together would be about ${after.toFixed(1)} times the equity: close to liquidation`));
    } else checks.push(ok('collateral', text));
  }

  const data = postOnly
    ? encodeCall('placeOrderExt', [market.id, buy, price, size, TIF_CODE[tif], 1, 0])
    : encodeCall('placeOrder', [market.id, buy, price, size, TIF_CODE[tif]]);
  const sim = await chain.simulate(from, data);
  checks.push(sim.ok ? ok('trial run on the node', 'the chain would accept this call now') : fail('trial run on the node', `the chain would refuse it: ${sim.reason}`));
  const tx = await unsigned(chain, data, sim.ok ? sim.gas : GAS_FALLBACK);
  checks.push(await gasCheck(chain, from, tx));

  const est = estimateFill(book, input.side, price, size);
  const ready = checks.every((c) => c.result !== 'failed');
  const fees = protocol.tradingFees;
  const name = market.listed ? market.symbol : `market ${market.id}`;
  const rest = postOnly ? 'it waits on the book and must not fill at once' : tif === 'gtc' ? 'the rest waits on the book until filled or cancelled' : tif === 'ioc' ? 'the rest is dropped' : 'it fills completely or not at all';
  return {
    ready,
    summary: `${buy ? 'Buy' : 'Sell'} ${size} ${name} at ${usd(price)} USD or better, ${tif}${postOnly ? ', post-only' : ''}: ${rest}. Order value ${notional} MRSN.`,
    order: {
      market_id: market.id,
      ...symbolField(market),
      side: input.side,
      size: size.toString(),
      limit_price_usd: priceToUsd(price, market.priceScale),
      chain_price: price.toString(),
      time_in_force: tif,
      post_only: postOnly,
      value_mrsn: notional.toString(),
      margin_mrsn: margin.toString(),
    },
    account: { signer: from, trades_for: owner, position_before: held.toString(), collateral_mrsn: now.collateral_mrsn, equity_mrsn: now.equity_mrsn },
    estimate_now: {
      fills_at_once: est.filled.toString(),
      avg_price_usd: est.filled ? priceToUsd(est.cost / est.filled, market.priceScale) : null,
      ...(fees ? { trading_fee_mrsn_at_most: Number(notional) * (fees.takerBps / 10_000) } : {}),
    },
    worst_case: reduces
      ? `It closes part or all of an open position at ${usd(price)} or better${fees ? ', minus the trading fee' : ''}. The collateral stays exposed to the other positions.`
      : `${buy ? `If it fills and the price then falls to zero it loses ${cap(notional, account.collateral)}` : `If it fills and the price then rises there is no upper limit on a short position, so it can lose all ${account.collateral} MRSN of collateral`}. All positions share one collateral: a loss here can also force the others to close (liquidation starts when equity falls below ${protocol.maintenanceMarginBps / 100}% of the value of all positions).`,
    checks,
    ...(ready ? { transaction: tx } : {}),
    notional,
    exposure,
    market,
    owner,
  };
}

/** The parts of a plan that go to the model. */
export function publicPlan(plan: OrderPlan): Prepared {
  const { notional: _n, exposure: _x, market: _m, owner: _o, ...rest } = plan;
  return rest;
}

/** Build the cancel of one resting order. */
export async function prepareCancel(chain: Chain, input: { from: string; order_id: string | number }): Promise<Prepared> {
  await chain.chainId();
  const from = parseAddress(input.from, 'from');
  const s = String(input.order_id).trim();
  if (!/^(\d{1,19}|0x[0-9a-f]{1,16})$/i.test(s)) throw new ToolError('order_id must be the number shown by get_account');
  const id = BigInt(s);
  const owner = (await chain.agentOf(from))?.owner ?? from;
  const [orders, markets] = await Promise.all([chain.openOrders(owner), chain.markets()]);
  const order = orders.find((o) => o.id === id);
  const m = markets.find((x) => x.id === order?.marketId);
  const checks: Check[] = [
    order ? ok('open order', `order ${id} is on the book for ${owner}`) : fail('open order', `${owner} has no open order ${id}: it was filled or cancelled, or it belongs to someone else`),
  ];
  const data = encodeCall('cancelOrder', [id]);
  const sim = await chain.simulate(from, data);
  if (!sim.ok) checks.push(fail('trial run on the node', `the chain would refuse it: ${sim.reason}`));
  else if (sim.result[0] !== 1n) checks.push(fail('trial run on the node', 'the call would run but cancel nothing'));
  else checks.push(ok('trial run on the node', 'the chain would cancel it now'));
  const tx = await unsigned(chain, data, sim.ok ? sim.gas : GAS_FALLBACK);
  checks.push(await gasCheck(chain, from, tx));
  const ready = checks.every((c) => c.result !== 'failed');
  return {
    ready,
    summary: `Cancel order ${id}${order && m ? `: ${order.side} ${order.size} ${m.listed ? m.symbol : `market ${m.id}`} at ${ratio(order.price, BigInt(m.priceScale))} USD` : ''}.`,
    worst_case: 'The order fills before the cancel runs. A cancel that finds nothing still succeeds as a transaction and only costs the network fee.',
    checks,
    ...(ready ? { transaction: tx } : {}),
  };
}

/** Build the permission for a trading key, or its end. Signed by the owner of the account, never by this server. */
export async function prepareAgent(chain: Chain, input: { owner: string; agent: string; hours?: number; revoke?: boolean }): Promise<Prepared> {
  await chain.chainId();
  const owner = parseAddress(input.owner, 'owner');
  const agent = parseAddress(input.agent, 'agent');
  const [grant, height, blockTime, account] = await Promise.all([chain.agentOf(agent), chain.height(), chain.blockTime(), chain.account(owner)]);
  const checks: Check[] = [];
  let data: string;
  let summary: string;
  let worst: string;
  if (input.revoke) {
    checks.push(grant?.owner === owner ? ok('permission', 'this key trades for the owner now') : fail('permission', 'this key has no running permission from the owner'));
    data = encodeCall('revokeAgent', [agent]);
    summary = `End the permission of ${agent} to trade for ${owner}, at once.`;
    worst = 'Orders the key already placed stay on the book: cancel them separately.';
  } else {
    const hours = input.hours ?? 168;
    const until = height + Math.ceil((hours * 3600) / (blockTime || chain.net.slotSeconds));
    if (agent === owner || agent === ZERO) checks.push(fail('trading key', 'the trading key must be a new address, not the owner itself'));
    else if (grant && grant.owner !== owner) checks.push(fail('trading key', 'this key already trades for another account: use a new key'));
    else checks.push(ok('trading key', grant ? 'renews a running permission' : 'this key trades for nobody else'));
    checks.push(until - height <= MAX_GRANT_BLOCKS ? ok('end date', `block ${until}, about ${hours} hours from now`) : fail('end date', 'the chain allows about 90 days at most'));
    const gas = await chain.balance(agent);
    checks.push(gas > 0n ? ok('fee money', `the key holds ${weiToMrsn(gas)} MRSN`) : warn('fee money', 'the key holds no MRSN: send it about 0.5 MRSN so it can pay network fees'));
    data = encodeCall('setAgent', [agent, until]);
    summary = `Let the key ${agent} place and cancel orders for ${owner} until block ${until} (about ${hours} hours). It cannot deposit, withdraw or move funds.`;
    worst = `Whoever holds the key can lose the account's trading collateral (${account.collateral} MRSN now) through bad trades until block ${until} or until you revoke it. It cannot withdraw anything. The permission itself carries no limit on order size or market.`;
  }
  const sim = await chain.simulate(owner, data);
  checks.push(sim.ok ? ok('trial run on the node', 'the chain would accept this call now') : fail('trial run on the node', `the chain would refuse it: ${sim.reason}`));
  const tx = await unsigned(chain, data, sim.ok ? sim.gas : GAS_FALLBACK);
  checks.push(await gasCheck(chain, owner, tx));
  const ready = checks.every((c) => c.result !== 'failed');
  return { ready, summary, worst_case: worst, checks, ...(ready ? { transaction: tx } : {}) };
}
