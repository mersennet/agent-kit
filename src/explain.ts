import { ORDERS, ORDERS_ABI, STAKING, STAKING_ABI, TOKEN_ABI, decodeCall, decodeRevert, parseHash, wordToAddress, words } from './abi.ts';
import { symbolField, type Chain, type Market } from './chain.ts';
import { cleanText } from './text.ts';
import { priceToUsd, toBig, weiToMrsn } from './units.ts';

type Json = Record<string, any>;
type Event = { domain: string; kind: string; data: Json };

const TIF = ['gtc', 'ioc', 'fok'];
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const num = (v: unknown) => Number(toBig(v ?? 0));
const lower = (v: unknown) => String(v ?? '').toLowerCase();

const at = (m: Market | undefined, price: bigint) => priceToUsd(price, m?.priceScale ?? 1);

/** Did it work, what was it, and what came of it. */
export async function explainTransaction(chain: Chain, hashInput: string) {
  const hash = parseHash(hashInput);
  const [tx, receipt] = await Promise.all([
    chain.rpc.call<Json | null>('eth_getTransactionByHash', [hash]),
    chain.rpc.call<Json | null>('eth_getTransactionReceipt', [hash]),
  ]);
  const base = { hash, explorer: `${chain.net.explorerUrl}/tx/${hash}` };
  if (!tx && !receipt) {
    return {
      ...base,
      status: 'not_found',
      summary: 'The node does not know this transaction. It was never sent to this network, it is still on its way, or it was dropped.',
    };
  }
  if (!receipt) {
    return { ...base, status: 'pending', from: tx!.from, to: tx!.to, summary: 'Waiting in the queue; it has not run yet. Blocks come about every 2 seconds.' };
  }
  const block = num(receipt.blockNumber);
  const [finalized, body, markets, protocol] = await Promise.all([
    chain.block('finalized').then((b) => (b ? num(b.number) : 0)).catch(() => 0),
    chain.rpc.call<Json | null>('eth_getBlockByNumber', [receipt.blockNumber, true]),
    chain.markets(),
    chain.protocol(),
  ]);
  const ok = receipt.status === '0x1';
  const input = String(tx?.input ?? '0x');
  const to = receipt.to ? lower(receipt.to) : null;
  const what = await describe(chain, { tx: tx ?? {}, receipt, input, to, ok, body, markets });
  const out: Json = {
    ...base,
    status: ok ? 'success' : 'failed',
    summary: what.summary,
    from: receipt.from,
    to: receipt.to,
    block,
    time: body ? new Date(num(body.timestamp) * 1000).toISOString() : null,
    final: finalized >= block,
    fee_mrsn: weiToMrsn(toBig(receipt.gasUsed) * toBig(receipt.effectiveGasPrice ?? 0), 9),
    ...what.fields,
  };
  if (to === ORDERS && block < protocol.unitsSince) {
    out.old_units = `This ran before block ${protocol.unitsSince}, when prices and collateral used other units. The amounts above are read with today's units and may be wrong.`;
  }
  if (!ok) Object.assign(out, await whyFailed(chain, tx, receipt, to));
  return out;
}

async function whyFailed(chain: Chain, tx: Json | null, receipt: Json, to: string | null): Promise<Json> {
  const recorded = decodeRevert(receipt.output ?? receipt.revertReason);
  const mine = to === ORDERS || to === STAKING;
  if (recorded) return mine ? { reason: cleanText(recorded, 160) } : { reason_untrusted: cleanText(recorded, 160) };
  if (tx && receipt.gasUsed === tx.gas) {
    return { reason: 'It used its whole gas limit. The gas limit was probably too low.' };
  }
  if (tx && to === ORDERS) {
    const now = await chain.simulate(lower(tx.from), tx.input);
    return {
      reason: 'The receipt does not carry the reason.',
      same_call_now: now.ok ? 'would be accepted' : `would be refused: ${now.reason}`,
    };
  }
  return { reason: 'The receipt does not carry the reason.' };
}

type Context = { tx: Json; receipt: Json; input: string; to: string | null; ok: boolean; body: Json | null; markets: Market[] };

async function describe(chain: Chain, c: Context): Promise<{ summary: string; fields: Json }> {
  const value = toBig(c.tx.value ?? 0);
  const failed = c.ok ? '' : ' It failed, so nothing changed except the network fee.';
  if (!c.to) {
    return { summary: `Contract creation.${failed}`, fields: { contract: c.receipt.contractAddress } };
  }
  if (c.to === ORDERS) return describeOrder(chain, c, failed);
  if (c.to === STAKING) {
    const d = decodeCall(c.input, STAKING_ABI);
    const amount = d?.args.amountWei ?? d?.args.selfStakeWei;
    const mrsn = typeof amount === 'string' ? ` of ${weiToMrsn(BigInt(amount))} MRSN` : '';
    return { summary: `Staking call ${d?.fn.name ?? 'unknown'}${mrsn}.${failed}`, fields: { call: d?.fn.signature ?? c.input.slice(0, 10), arguments: d?.args } };
  }
  if (c.input === '0x') {
    return { summary: `Transfer of ${weiToMrsn(value, 18)} MRSN from ${c.receipt.from} to ${c.receipt.to}.${failed}`, fields: { value_mrsn: weiToMrsn(value, 18) } };
  }
  const known = Object.entries(chain.net.contracts).find(([, a]) => lower(a) === c.to)?.[0];
  const d = decodeCall(c.input, TOKEN_ABI);
  const transfers = c.ok ? await tokenTransfers(chain, c.receipt.logs ?? []) : [];
  return {
    summary: `Call of ${d ? d.fn.signature : `function ${c.input.slice(0, 10)}`} on contract ${known ?? c.receipt.to}.${failed}`,
    fields: {
      ...(known ? { contract_name: known } : {}),
      ...(value ? { value_mrsn: weiToMrsn(value, 18) } : {}),
      ...(d ? { arguments: d.args } : {}),
      events: (c.receipt.logs ?? []).length,
      ...(transfers.length ? { token_transfers: transfers } : {}),
    },
  };
}

/** ERC-20 transfers in the logs, at most ten. Token names are written by whoever made the token. */
async function tokenTransfers(chain: Chain, logs: Json[]): Promise<Json[]> {
  const found = logs.filter((l) => l.topics?.[0] === TRANSFER && l.topics.length === 3).slice(0, 10);
  const read = (token: string, selector: string) =>
    chain.rpc.cache.get(`token:${token}:${selector}`, 3_600_000, () => chain.rpc.call<string>('eth_call', [{ to: token, data: selector }, 'latest']).catch(() => '0x'));
  return Promise.all(
    found.map(async (l) => {
      const [dec, sym] = await Promise.all([read(l.address, '0x313ce567'), read(l.address, '0x95d89b41')]);
      const decimals = Number(words(dec)[0] ?? 18n);
      const w = words(sym);
      const symbol = w.length > 2 ? Buffer.from(sym.slice(2 + 128, 2 + 128 + Number(w[1]! % 128n) * 2), 'hex').toString('utf8') : '';
      const raw = toBig(l.data);
      const scale = 10n ** BigInt(Math.min(decimals, 36));
      return {
        token: l.address,
        symbol_untrusted: cleanText(symbol, 24),
        from: wordToAddress(BigInt(l.topics[1])),
        to: wordToAddress(BigInt(l.topics[2])),
        amount: `${raw / scale}${raw % scale ? `.${(raw % scale).toString().padStart(decimals, '0').replace(/0+$/, '')}` : ''}`,
      };
    }),
  );
}

/** The order book events of this transaction. Events carry no hash, so an order is found by its exact terms. */
function eventsOf(c: Context, owner: string, args: Record<string, string | boolean>): { placed: Event | null; trades: Event[] } {
  const events: Event[] = (c.body?.domainEvents ?? []).filter((e: Event) => e.domain === 'mersennet_orders');
  const side = args.isBuy ? 'buy' : 'sell';
  const same = (e: Event) =>
    e.kind === 'order_submitted' &&
    lower(e.data.owner) === owner &&
    toBig(e.data.market_id) === BigInt(args.marketId as string) &&
    e.data.side === side &&
    toBig(e.data.price) === BigInt(args.price as string) &&
    toBig(e.data.size) === BigInt(args.size as string);
  const twins = (c.body?.transactions ?? []).filter((t: Json) => lower(t.from) === lower(c.receipt.from) && t.input === c.input);
  const nth = Math.max(0, twins.findIndex((t: Json) => lower(t.hash) === lower(c.receipt.transactionHash)));
  const index = events.map((e, i) => (same(e) ? i : -1)).filter((i) => i >= 0)[nth];
  if (index === undefined) return { placed: null, trades: [] };
  const trades: Event[] = [];
  for (const e of events.slice(index + 1)) {
    if (e.kind !== 'trade') break;
    trades.push(e);
  }
  return { placed: events[index]!, trades };
}

async function describeOrder(chain: Chain, c: Context, failed: string): Promise<{ summary: string; fields: Json }> {
  const d = decodeCall(c.input, ORDERS_ABI);
  if (!d) return { summary: `Order book call ${c.input.slice(0, 10)}, not known to this server.${failed}`, fields: {} };
  const from = lower(c.receipt.from);
  const grant = await chain.agentOf(from);
  const owner = grant?.owner ?? from;
  const via = grant ? { trading_key_for: grant.owner } : {};
  const a = d.args;
  const market = c.markets.find((m) => String(m.id) === a.marketId);
  const tag = market ? (market.listed ? market.symbol : `market ${market.id}`) : `market ${String(a.marketId)}`;

  if (d.fn.name === 'placeOrder' || d.fn.name === 'placeOrderExt') {
    const price = BigInt(a.price as string);
    const side = a.isBuy ? 'buy' : 'sell';
    const tif = TIF[Number(a.tif)] ?? String(a.tif);
    const order = {
      market_id: Number(a.marketId),
      ...(market ? symbolField(market) : {}),
      side,
      size: a.size,
      limit_price_usd: at(market, price),
      time_in_force: tif,
      ...(a.flags !== undefined ? { post_only: (Number(a.flags) & 1) === 1, expires_at_block: Number(a.expireAtBlock) || null } : {}),
    };
    const text = `Order to ${side} ${String(a.size)} ${tag} at ${at(market, price)} USD (${tif}).`;
    if (!c.ok) return { summary: text + failed, fields: { order, ...via } };
    const { placed, trades } = eventsOf(c, owner, a);
    if (!placed) return { summary: `${text} The transaction ran, but its order event was not found in the block.`, fields: { order, ...via } };
    const filled = num(placed.data.filled);
    const cost = trades.reduce((s, t) => s + at(market, toBig(t.data.price)) * num(t.data.size), 0);
    const remaining = num(placed.data.remaining);
    const id = placed.data.order_id ? toBig(placed.data.order_id).toString() : null;
    const result = id ? ` ${remaining} rests on the book as order ${id}.` : remaining || filled < Number(a.size) ? ' The rest was not placed.' : '';
    return {
      summary: `${text} ${filled ? `Filled ${filled} at an average of ${round(cost / filled)} USD.` : 'Nothing was filled at once.'}${result}`,
      fields: { order: { ...order, filled, avg_fill_usd: filled ? round(cost / filled) : null, resting: id ? remaining : 0, order_id: id }, ...via },
    };
  }
  if (d.fn.name === 'cancelOrder') {
    const done = (c.body?.domainEvents ?? []).some((e: Event) => e.kind === 'order_cancelled' && toBig(e.data.order_id) === BigInt(a.orderId as string));
    return {
      summary: `Cancel of order ${String(a.orderId)}. ${!c.ok ? failed.trim() : done ? 'The order was taken off the book.' : 'The transaction ran, but no order was cancelled: it was already filled, cancelled or never existed.'}`,
      fields: { order_id: a.orderId, cancelled: c.ok && done, ...via },
    };
  }
  if (d.fn.name === 'setAgent') {
    const end = Number(a.expiresAtBlock);
    return {
      summary: `${c.receipt.from} let the key ${String(a.agent)} trade for it ${end ? `until block ${end}` : 'with no end date'}. The key can place and cancel orders and cannot move funds out.${failed}`,
      fields: { agent: a.agent, expires_at_block: end || null },
    };
  }
  if (d.fn.name === 'depositCollateral' || d.fn.name === 'withdrawCollateral') {
    const verb = d.fn.name === 'depositCollateral' ? 'Deposit' : 'Withdrawal';
    return {
      summary: `${verb} of ${String(a.amount)} MRSN of trading collateral.${failed}`,
      fields: {
        amount_mrsn: a.amount,
        ...(verb === 'Withdrawal' && c.ok ? { note: 'A withdrawal the exchange refuses can still show as a successful transaction. Compare the collateral with get_account.' } : {}),
      },
    };
  }
  return { summary: `Order book call ${d.fn.signature}.${failed}`, fields: { arguments: d.args, ...via } };
}

const round = (n: number) => Number(n.toPrecision(10));

