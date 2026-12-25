import { ORDERS, STAKING, ZERO, decodeRevert, encodeCall, wordToAddress, words } from './abi.ts';
import { ToolError } from './errors.ts';
import type { Network } from './network.ts';
import { Api, Rpc, RpcError } from './rpc.ts';
import { cleanText } from './text.ts';
import { priceToUsd, toBig, toHex } from './units.ts';

export type Market = {
  id: number;
  symbol: string;
  listed: boolean;
  status: string;
  halted: boolean;
  tick: bigint;
  lot: bigint;
  priceScale: number;
  mark: bigint;
  last: bigint;
};

export type Protocol = {
  height: number;
  initialMarginBps: number;
  maintenanceMarginBps: number;
  weiPerUnit: bigint;
  baseFeeWei: bigint;
  minBaseFeeWei: bigint;
  gasSplitBps: { burned: number; proposer: number; treasury: number } | null;
  tradingFees: { takerBps: number; makerBps: number } | null;
  insuranceFund: bigint;
  /** Units of prices and collateral last changed at this block; older transactions read differently. */
  unitsSince: number;
};

export type OpenOrder = { id: bigint; marketId: number; side: 'buy' | 'sell'; price: bigint; size: bigint };
export type Position = { marketId: number; size: bigint; entry: bigint; realizedPnl: bigint };
export type Account = { collateral: bigint; tokenCollateral: Array<{ token: string; amount: bigint }>; positions: Position[] };
export type Grant = { owner: string; expiresAtBlock: number } | null;
export type Level = { price: bigint; size: bigint };
export type Book = { bids: Level[]; asks: Level[] };

type Json = Record<string, any>;

/** Symbol of a market for an answer: plain for listed markets, marked as user text for the others. */
export const symbolField = (m: Market) => (m.listed ? { symbol: m.symbol } : { symbol_untrusted: m.symbol });

/** Reads from the node and the trade API, decoded. */
export class Chain {
  readonly net: Network;
  readonly rpc: Rpc;
  readonly api: Api;

  constructor(net: Network) {
    this.net = net;
    this.rpc = new Rpc(net.rpcUrl);
    this.api = new Api(net.apiUrl);
  }

  /** The node's chain id; an error when it is not the network this server is set up for. */
  chainId(): Promise<number> {
    return this.rpc.cache.get('chainId', 60_000, async () => {
      const id = Number(toBig(await this.rpc.call('eth_chainId')));
      if (id !== this.net.chainId) {
        throw new ToolError(`the node is on chain ${id}, this server is set up for chain ${this.net.chainId}`);
      }
      return id;
    });
  }

  height(): Promise<number> {
    return this.rpc.cache.get('height', 1_000, async () => Number(toBig(await this.rpc.call('eth_blockNumber'))));
  }

  block(tag: string | number): Promise<Json | null> {
    const t = typeof tag === 'number' ? toHex(tag) : tag;
    return this.rpc.call<Json | null>('eth_getBlockByNumber', [t, false]);
  }

  /** Seconds per block over the last 1,000 blocks. */
  blockTime(): Promise<number> {
    return this.rpc.cache.get('blockTime', 300_000, async () => {
      const head = await this.height();
      const span = Math.min(1_000, head - 1);
      if (span < 1) return this.net.slotSeconds;
      const [a, b] = await Promise.all([this.block(head), this.block(head - span)]);
      if (!a || !b) return this.net.slotSeconds;
      return Math.round((Number(toBig(a.timestamp) - toBig(b.timestamp)) / span) * 100) / 100;
    });
  }

  protocol(): Promise<Protocol> {
    return this.rpc.cache.get('protocol', 10_000, async () => {
      const p = await this.rpc.call<Json>('mersennet_orders_getProtocol');
      const f = p.fees?.active ? p.fees : null;
      const t = p.tradingFees?.active ? p.tradingFees : null;
      return {
        height: Number(p.height),
        initialMarginBps: Number(p.initialMarginBps),
        maintenanceMarginBps: Number(p.maintenanceMarginBps),
        weiPerUnit: toBig(p.weiPerCollateralUnit),
        baseFeeWei: f ? toBig(f.baseFeeWei) : 0n,
        minBaseFeeWei: f ? toBig(f.minBaseFeeWei) : 0n,
        gasSplitBps: f ? { burned: f.burnBps, proposer: f.proposerBps, treasury: f.treasuryBps } : null,
        tradingFees: t ? { takerBps: Number(t.takerBps), makerBps: Number(t.makerBps) } : null,
        insuranceFund: toBig(p.insuranceFund ?? 0),
        unitsSince: Math.max(0, ...['settlementHeight', 'priceScaleHeight', 'markPriceHeight'].map((k) => Number(p.switches?.[k] ?? 0))),
      };
    });
  }

  /** Every market on the chain. `listed` = shown by the trading terminal; anyone can create the others. */
  markets(): Promise<Market[]> {
    return this.rpc.cache.get('markets', 1_500, async () => {
      const [raw, listed] = await Promise.all([
        this.rpc.call<Json[]>('mersennet_orders_getMarkets'),
        this.listedIds().catch(() => new Set(this.net.listedMarkets)),
      ]);
      return raw.map((m) => ({
        id: Number(m.id),
        symbol: cleanText(m.symbol, 32),
        listed: listed.has(Number(m.id)),
        status: cleanText(m.status, 16),
        halted: m.status !== 'active' || m.breaker === true,
        tick: toBig(m.tickSize) || 1n,
        lot: toBig(m.lotSize) || 1n,
        priceScale: Number(m.priceScale ?? 1),
        mark: toBig(m.markPrice ?? m.lastPrice ?? 0),
        last: toBig(m.lastPrice ?? 0),
      }));
    });
  }

  private async listedIds(): Promise<Set<number>> {
    const r = await this.api.get<{ markets: Array<{ id: number }> }>('/markets', 300_000);
    return new Set(r.markets.map((m) => Number(m.id)));
  }

  /** A market by id ("2", 2) or by the symbol of a listed market ("BTC", "BTC/USD"). */
  async market(ref: string | number): Promise<Market> {
    const all = await this.markets();
    const s = String(ref).trim();
    if (/^\d{1,9}$/.test(s)) {
      const m = all.find((x) => x.id === Number(s));
      if (m) return m;
    } else {
      const base = s.toUpperCase().replace(/[-/]?USD$/, '');
      const m = all.find((x) => x.listed && x.symbol.toUpperCase() === base);
      if (m) return m;
    }
    throw new ToolError(
      `no market "${cleanText(s, 24)}"`,
      `Listed markets: ${all.filter((x) => x.listed).map((x) => `${x.id} ${x.symbol}`).join(', ')}. A market created by a user is reached by its id only.`,
    );
  }

  /** Resting orders by price, best price first on both sides. */
  book(marketId: number): Promise<Book> {
    return this.rpc.cache.get(`book:${marketId}`, 800, async () => {
      const b = await this.rpc.call<{ bids: Json[]; asks: Json[] } | null>('mersennet_orders_getOrderBook', [toHex(marketId)]);
      const side = (l: Json[] | undefined) => (l ?? []).map((x) => ({ price: toBig(x.price), size: toBig(x.size) }));
      return {
        bids: side(b?.bids).sort((x, y) => (x.price > y.price ? -1 : 1)),
        asks: side(b?.asks).sort((x, y) => (x.price < y.price ? -1 : 1)),
      };
    });
  }

  async account(address: string): Promise<Account> {
    const a = await this.rpc.call<Json>('mersennet_orders_getAccount', [address]);
    return {
      collateral: toBig(a.collateral ?? 0),
      tokenCollateral: (a.tokenCollateral ?? []).map((t: Json) => ({ token: String(t.token), amount: toBig(t.amount) })),
      positions: (a.positions ?? [])
        .map((p: Json) => ({
          marketId: Number(p.marketId),
          size: toBig(p.size),
          entry: toBig(p.entryPrice),
          realizedPnl: toBig(p.realizedPnl ?? 0),
        }))
        .filter((p: Position) => p.size !== 0n),
    };
  }

  async openOrders(address: string): Promise<OpenOrder[]> {
    const raw = await this.rpc.call<Json[]>('mersennet_orders_getOpenOrders', [address]);
    return raw.map((o) => ({
      id: toBig(o.id),
      marketId: Number(toBig(o.market_id)),
      side: o.side === 'sell' ? 'sell' : 'buy',
      price: toBig(o.price),
      size: toBig(o.size),
    }));
  }

  /** The account a key trades for, or null when it is not a trading key (or its permission has ended). */
  async agentOf(address: string): Promise<Grant> {
    const w = words(await this.view('agentOf', [address]));
    const owner = wordToAddress(w[0] ?? 0n);
    const expiresAtBlock = Number(w[1] ?? 0n);
    if (owner === ZERO) return null;
    if (expiresAtBlock !== 0 && (await this.height()) > expiresAtBlock) return null;
    return { owner, expiresAtBlock };
  }

  async agentsOf(owner: string): Promise<Array<{ agent: string; expiresAtBlock: number }>> {
    const r = await this.rpc.call<Json>('mersennet_orders_getAgents', [owner]);
    return (r.agents ?? [])
      .filter((a: Json) => !a.expired)
      .map((a: Json) => ({ agent: String(a.agent), expiresAtBlock: Number(a.expiresAtBlock) }));
  }

  async balance(address: string): Promise<bigint> {
    return toBig(await this.rpc.call('eth_getBalance', [address, 'latest']));
  }

  async nonce(address: string, tag: 'latest' | 'pending' = 'pending'): Promise<number> {
    return Number(toBig(await this.rpc.call('eth_getTransactionCount', [address, tag])));
  }

  /** A read of the order book precompile. */
  view(fn: string, args: unknown[] = [], from?: string): Promise<string> {
    return this.rpc.call<string>('eth_call', [{ ...(from ? { from } : {}), to: ORDERS, data: encodeCall(fn, args) }, 'latest']);
  }

  /**
   * What the chain would answer if `from` sent this call to the order book now.
   * Nothing is sent. A refusal comes back as the chain's own reason.
   */
  async simulate(from: string, data: string): Promise<{ ok: true; result: bigint[]; gas: bigint } | { ok: false; reason: string }> {
    const tx = { from, to: ORDERS, data, value: '0x0' };
    try {
      const [out, gas] = await Promise.all([
        this.rpc.call<string>('eth_call', [tx, 'latest']),
        this.rpc.call<string>('eth_estimateGas', [tx]),
      ]);
      return { ok: true, result: words(out), gas: toBig(gas) };
    } catch (e) {
      if (!(e instanceof RpcError)) throw e;
      return { ok: false, reason: cleanText(decodeRevert(e.data) ?? e.message.replace(/^execution reverted:? ?/, ''), 160) || 'refused' };
    }
  }

  async hasCode(address: string): Promise<boolean> {
    if (address === ORDERS || address === STAKING) return true;
    return this.rpc.cache.get(`code:${address}`, 3_600_000, async () => {
      const code = await this.rpc.call<string>('eth_getCode', [address, 'latest']);
      return code !== '0x' && code !== null;
    });
  }

  /** Accounts in MRSN and USD: equity at the mark, margin in use. One MRSN of collateral counts as one USD. */
  async valued(a: Account) {
    const [markets, p] = await Promise.all([this.markets(), this.protocol()]);
    let pnl = 0n;
    let notional = 0n;
    const positions = a.positions.map((pos) => {
      const m = markets.find((x) => x.id === pos.marketId);
      const scale = BigInt(m?.priceScale ?? 1);
      const mark = m?.mark || pos.entry;
      const abs = pos.size < 0n ? -pos.size : pos.size;
      const value = (mark * abs) / scale;
      const u = (pos.size * (mark - pos.entry)) / scale;
      pnl += u;
      notional += value;
      return {
        market_id: pos.marketId,
        ...(m ? symbolField(m) : {}),
        side: pos.size > 0n ? 'long' : 'short',
        size: Number(abs),
        entry_usd: priceToUsd(pos.entry, Number(scale)),
        mark_usd: priceToUsd(mark, Number(scale)),
        value_mrsn: Number(value),
        unrealized_pnl_mrsn: Number(u),
      };
    });
    const equity = a.collateral + pnl;
    return {
      positions,
      collateral_mrsn: Number(a.collateral),
      equity_mrsn: Number(equity),
      positions_value_mrsn: Number(notional),
      maintenance_margin_mrsn: Number((notional * BigInt(p.maintenanceMarginBps)) / 10_000n),
      leverage: equity > 0n ? Math.round((Number(notional) / Number(equity)) * 100) / 100 : null,
    };
  }
}

