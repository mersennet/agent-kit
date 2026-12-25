import { ORDERS, STAKING, checksum, parseAddress } from './abi.ts';
import { symbolField, type Chain, type Market } from './chain.ts';
import { cleanText } from './text.ts';
import { priceToUsd, toBig, weiToMrsn } from './units.ts';

type Json = Record<string, any>;
const pick = <T>(r: PromiseSettledResult<T>): T | null => (r.status === 'fulfilled' ? r.value : null);
const usd = (m: Market, p: bigint | undefined) => (p ? priceToUsd(p, m.priceScale) : null);

export async function networkFacts(chain: Chain) {
  const { net } = chain;
  const [chainId, height, finalized, blockTime, protocol, client] = await Promise.all([
    chain.chainId(),
    chain.height(),
    chain.block('finalized'),
    chain.blockTime(),
    chain.protocol(),
    chain.rpc.cache.get('client', 60_000, () => chain.rpc.call<string>('web3_clientVersion')),
  ]);
  const contracts = await Promise.all(
    Object.entries(net.contracts).map(async ([name, address]) => ({ name, address, on_chain: await chain.hasCode(address) })),
  );
  const gwei = (wei: bigint) => Number(wei) / 1e9;
  return {
    name: net.name,
    testnet: net.testnet,
    chain_id: chainId,
    chain_id_hex: `0x${chainId.toString(16)}`,
    native_token: 'MRSN, 18 decimals, no value on this testnet',
    rpc: net.rpcUrl,
    websocket: net.wsUrl,
    trade_api: net.apiUrl,
    trading_terminal: net.tradeUrl,
    explorer: `${net.explorerUrl} (/tx/<hash>, /address/<address>, /block/<number>)`,
    docs: net.docsUrl,
    faucet: {
      url: net.faucetUrl,
      claim_mrsn: net.faucetClaimMrsn,
      how: 'A person opens the page, pastes the address to fund and claims. The page has a human check: ask your user to do it.',
    },
    block: height,
    finalized_block: finalized ? Number(toBig(finalized.number)) : null,
    seconds_per_block: blockTime,
    node_version: cleanText(client, 60),
    fees: {
      base_fee_gwei: gwei(protocol.baseFeeWei),
      lowest_base_fee_gwei: gwei(protocol.minBaseFeeWei),
      tip: 'none',
      gas_split_bps: protocol.gasSplitBps,
      trading_fee_bps: protocol.tradingFees ?? 'none on this network',
    },
    order_book: {
      precompile: ORDERS,
      initial_margin_pct: protocol.initialMarginBps / 100,
      maintenance_margin_pct: protocol.maintenanceMarginBps / 100,
      collateral_unit: `1 unit = ${weiToMrsn(protocol.weiPerUnit, 18)} MRSN`,
      funding_payments: net.fundingPayments,
    },
    staking_precompile: STAKING,
    contracts,
    limits: { rpc: '100 requests a second per IP address', trade_api: '600 requests a minute per IP address', eth_getLogs: '2,000 blocks per call' },
  };
}

export async function listMarkets(chain: Chain, all: boolean) {
  const [marketsR, tickersR, indexR] = await Promise.allSettled([
    chain.markets(),
    chain.api.get<{ tickers: Json[] }>('/tickers', 3_000),
    chain.api.get<{ prices: Record<string, number> }>('/markets/index-prices', 10_000),
  ]);
  if (marketsR.status === 'rejected') throw marketsR.reason;
  const tickers = pick(tickersR)?.tickers ?? [];
  const index = pick(indexR)?.prices ?? {};
  const markets = marketsR.value
    .filter((m) => all || m.listed)
    .map((m) => {
      const t = tickers.find((x) => Number(x.marketId) === m.id);
      return {
        id: m.id,
        ...symbolField(m),
        listed: m.listed,
        status: m.halted ? 'halted' : 'active',
        mark_usd: usd(m, m.mark),
        last_trade_usd: usd(m, m.last),
        ...(t
          ? {
              best_bid_usd: t.bestBid,
              best_ask_usd: t.bestAsk,
              change_24h_pct: t.change24h,
              high_24h_usd: t.high24h,
              low_24h_usd: t.low24h,
              volume_24h_usd: t.volume24h,
              open_interest_usd: t.openInterest,
            }
          : {}),
        outside_price_usd: index[String(m.id)] ?? null,
        price_step_usd: priceToUsd(m.tick, m.priceScale),
        price_scale: m.priceScale,
        smallest_size: Number(m.lot),
      };
    });
  return {
    markets,
    ...(tickersR.status === 'rejected' ? { missing: 'The trade API did not answer: bid, ask and 24 h figures are left out.' } : {}),
    note: 'Testnet figures. Most volume comes from automated traders and is not a measure of demand.',
  };
}

export async function orderBook(chain: Chain, ref: string | number, depth: number) {
  const m = await chain.market(ref);
  const [book, block] = await Promise.all([chain.book(m.id), chain.height()]);
  const side = (l: typeof book.bids) => l.slice(0, depth).map((x) => [priceToUsd(x.price, m.priceScale), Number(x.size)]);
  const [bid, ask] = [book.bids[0]?.price, book.asks[0]?.price];
  return {
    market_id: m.id,
    ...symbolField(m),
    block,
    mark_usd: usd(m, m.mark),
    best_bid_usd: usd(m, bid),
    best_ask_usd: usd(m, ask),
    spread_usd: bid && ask ? priceToUsd(ask - bid, m.priceScale) : null,
    levels: 'each level is [price_usd, size], best price first',
    bids: side(book.bids),
    asks: side(book.asks),
  };
}

export async function trades(chain: Chain, ref: string | number, limit: number) {
  const m = await chain.market(ref);
  if (!m.listed) return { market_id: m.id, ...symbolField(m), trades: [], note: 'The trade API follows listed markets only.' };
  const r = await chain.api.get<{ trades: Json[]; total: number }>(`/trades/${m.id}?limit=${limit}`);
  return {
    market_id: m.id,
    ...symbolField(m),
    columns: ['time', 'block', 'taker_side', 'price_usd', 'size', 'taker', 'maker'],
    trades: r.trades.map((t) => [t.time, Number(t.block), t.side, t.price, t.size, t.taker, t.maker]),
  };
}

export const RESOLUTIONS = ['1m', '5m', '15m', '1h', '4h', '1d', '1w'] as const;
const SECONDS: Record<(typeof RESOLUTIONS)[number], number> = { '1m': 60, '5m': 300, '15m': 900, '1h': 3_600, '4h': 14_400, '1d': 86_400, '1w': 604_800 };

export async function candles(chain: Chain, ref: string | number, resolution: (typeof RESOLUTIONS)[number], limit: number) {
  const m = await chain.market(ref);
  if (!m.listed) return { market_id: m.id, ...symbolField(m), candles: [], note: 'The trade API follows listed markets only.' };
  // The start is rounded so that repeated questions share one answer.
  const step = SECONDS[resolution];
  const from = (Math.floor(Date.now() / 1000 / step) - limit + 1) * step;
  const r = await chain.api.get<{ candles: Json[] }>(`/candles/${m.id}?resolution=${resolution}&limit=${limit}&from=${from}`, 5_000);
  return {
    market_id: m.id,
    ...symbolField(m),
    resolution,
    columns: ['start', 'open', 'high', 'low', 'close', 'volume_units', 'trades'],
    candles: r.candles.map((c) => [new Date(Number(c.time) * 1000).toISOString(), c.open, c.high, c.low, c.close, c.volume, c.trades]),
    note: 'Oldest first. The last candle is still open.',
  };
}

export async function account(chain: Chain, input: string, fills: number) {
  const asked = parseAddress(input);
  const grant = await chain.agentOf(asked);
  const address = grant?.owner ?? asked;
  const [acc, orders, agents, balance, markets, height, history] = await Promise.all([
    chain.account(address),
    chain.openOrders(address),
    chain.agentsOf(address),
    chain.balance(address),
    chain.markets(),
    chain.height(),
    fills ? chain.api.get<{ trades: Json[] }>(`/trades/user/${address}?limit=${fills}`).catch(() => null) : null,
  ]);
  const value = await chain.valued(acc);
  const shown = orders.slice(0, 50);
  return {
    address: checksum(address),
    ...(grant ? { asked_for: checksum(asked), asked_for_is: 'a trading key of this account; orders, positions and collateral are on the account' } : {}),
    block: height,
    wallet_mrsn: weiToMrsn(balance),
    ...value,
    ...(acc.tokenCollateral.some((t) => t.amount > 0n) ? { token_collateral: acc.tokenCollateral.map((t) => ({ token: t.token, raw_amount: t.amount.toString() })) } : {}),
    open_orders: shown.map((o) => {
      const m = markets.find((x) => x.id === o.marketId);
      return { order_id: o.id.toString(), market_id: o.marketId, ...(m ? symbolField(m) : {}), side: o.side, price_usd: priceToUsd(o.price, m?.priceScale ?? 1), size: Number(o.size) };
    }),
    ...(orders.length > shown.length ? { open_orders_total: orders.length } : {}),
    trading_keys: agents.map((a) => ({ key: checksum(a.agent), expires_at_block: a.expiresAtBlock || null })),
    ...(fills
      ? history
        ? {
            fills: history.trades.map((t) => {
              const maker = String(t.maker).toLowerCase() === address;
              const side = maker ? (t.side === 'buy' ? 'sell' : 'buy') : t.side;
              return { time: t.time, block: Number(t.block), market_id: t.marketId, side, role: maker ? 'maker' : 'taker', price_usd: t.price, size: t.size };
            }),
          }
        : { fills: null, missing: 'The trade API did not answer: recent fills are left out.' }
      : {}),
    note: 'wallet_mrsn is outside the exchange and pays network fees; collateral_mrsn is on the exchange and backs positions.',
  };
}

export async function validators(chain: Chain, opts: { address?: string; status?: string; limit: number }) {
  const [set, latest, finalized] = await Promise.all([
    chain.rpc.cache.get('validators', 5_000, () => chain.rpc.call<Json>('mersennet_validatorSet')),
    chain.height(),
    chain.block('finalized'),
  ]);
  const list = (set.validators as Json[]).map((v) => ({ ...v, stake: toBig(v.votingStake) })) as Array<Json & { stake: bigint }>;
  const total = list.reduce((s, v) => s + v.stake, 0n);
  const active = list.filter((v) => v.status === 'active');
  const activeStake = active.reduce((s, v) => s + v.stake, 0n);
  const counts: Record<string, number> = {};
  for (const v of list) counts[String(v.status)] = (counts[String(v.status)] ?? 0) + 1;
  const want = opts.address ? parseAddress(opts.address) : null;
  const rows = list
    .filter((v) => (!want || v.identity === want || v.operator === want) && (!opts.status || v.status === opts.status))
    .sort((a, b) => (a.stake > b.stake ? -1 : 1));
  const f = finalized ? Number(toBig(finalized.number)) : null;
  return {
    block: latest,
    finalized_block: f,
    blocks_not_final_yet: f === null ? null : Math.max(0, latest - f),
    seconds_per_block: await chain.blockTime(),
    epoch: set.epoch,
    next_epoch_at_block: set.nextEpochAt,
    counts,
    largest_active_set: set.params?.maxValidators,
    lowest_self_stake_mrsn: weiToMrsn(toBig(set.params?.minSelfStake ?? 0)),
    total_stake_mrsn: weiToMrsn(total, 0),
    active_stake_pct: total ? Number((activeStake * 1000n) / total) / 10 : null,
    matching: rows.length,
    validators: rows.slice(0, opts.limit).map((v) => ({
      identity: v.identity,
      operator: v.operator,
      status: v.status,
      stake_mrsn: weiToMrsn(v.stake, 0),
      delegated_mrsn: weiToMrsn(toBig(v.delegated ?? 0), 0),
      commission_pct: Number(v.commissionBps) / 100,
      this_epoch: { proposed: v.proposedSlots, missed: v.missedSlots, benched: v.benched },
      ...(v.status === 'jailed' ? { jailed_until_epoch: v.jailedUntilEpoch } : {}),
    })),
  };
}
