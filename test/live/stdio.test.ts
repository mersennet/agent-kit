/** Starts the built server on stdio and calls every tool against the public network. Reads only: nothing is signed or sent. */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { loadNetwork } from '../../src/network.ts';

const cli = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));
const net = loadNetwork();
const client = new Client({ name: 'live-test', version: '0' });
const used = new Set<string>();
const call = async (name: string, args: Record<string, unknown> = {}): Promise<any> => {
  used.add(name);
  const r = await client.callTool({ name, arguments: args });
  assert.ok(!r.isError, `${name}: ${JSON.stringify(r.content)}`);
  assert.deepEqual(JSON.parse((r.content as any)[0].text), r.structuredContent, 'text and structured answer are the same');
  return r.structuredContent;
};
const refused = async (name: string, args: Record<string, unknown>): Promise<string> => {
  const r = await client.callTool({ name, arguments: args });
  assert.equal(r.isError, true, name);
  return (r.content as any)[0].text;
};

before(() => client.connect(new StdioClientTransport({ command: process.execPath, args: [cli], env: { PATH: process.env.PATH!, ...(process.env.MERSENNET_NETWORK ? { MERSENNET_NETWORK: process.env.MERSENNET_NETWORK } : {}) } })));
after(() => client.close());

/** An address that trades often: taken from the last trades, so nothing is hard-coded. */
let trader = '';

test('get_network: facts come from the node and every listed contract is there', async () => {
  const n = await call('get_network');
  assert.equal(n.chain_id, net.chainId);
  assert.ok(n.block > 0 && n.finalized_block <= n.block);
  assert.ok(n.seconds_per_block > 1 && n.seconds_per_block < 6, String(n.seconds_per_block));
  assert.equal(n.order_book.collateral_unit, '1 unit = 1 MRSN');
  assert.ok(n.contracts.length && n.contracts.every((c: any) => c.on_chain), JSON.stringify(n.contracts));
});

test('list_markets, get_order_book: prices, steps and book agree', async () => {
  const { markets } = await call('list_markets');
  assert.deepEqual(markets.map((m: any) => m.id).sort((a: number, b: number) => a - b), net.listedMarkets);
  for (const m of markets) {
    assert.ok(m.symbol && m.mark_usd > 0 && m.price_step_usd > 0, JSON.stringify(m));
    assert.ok(m.best_bid_usd < m.best_ask_usd, m.symbol);
  }
  for (const symbol of ['BTC', 'ARB']) {
    const b = await call('get_order_book', { market: symbol, depth: 5 });
    assert.ok(b.bids.length && b.asks.length);
    assert.ok(b.best_bid_usd < b.best_ask_usd);
    const prices = (l: any[]) => l.map((x) => x[0]);
    assert.deepEqual(prices(b.bids), [...prices(b.bids)].sort((x, y) => y - x));
    assert.deepEqual(prices(b.asks), [...prices(b.asks)].sort((x, y) => x - y));
    assert.ok(Math.abs(b.best_bid_usd / b.mark_usd - 1) < 0.05, `${symbol} units`);
  }
});

test('get_trades, get_candles', async () => {
  const t = await call('get_trades', { market: 1, limit: 5 });
  assert.equal(t.trades.length, 5);
  assert.match(t.trades[0][5], /^0x[0-9a-f]{40}$/i);
  trader = t.trades[0][5];
  const c = await call('get_candles', { market: 'ETH', resolution: '1h', limit: 6 });
  assert.ok(c.candles.length > 0 && c.candles.length <= 6);
  for (const [, open, high, low, close] of c.candles) assert.ok(low <= Math.min(open, close) && high >= Math.max(open, close));
  assert.ok(c.candles.every((x: any, i: number, l: any[]) => !i || x[0] > l[i - 1][0]), 'oldest first');
});

test('get_account: wallet, positions, fills, and an empty address', async () => {
  const a = await call('get_account', { address: trader, fills: 3 });
  assert.equal(a.address.toLowerCase(), trader.toLowerCase());
  assert.ok(Array.isArray(a.positions) && Array.isArray(a.open_orders) && a.fills.length > 0);
  const none = await call('get_account', { address: '0x00000000000000000000000000000000000000aa', fills: 0 });
  assert.deepEqual([none.positions, none.open_orders, none.collateral_mrsn], [[], [], 0]);
});

test('explain_transaction: a recent one, and one that does not exist', async () => {
  const rpc = async (method: string, params: unknown[]) =>
    ((await (await fetch(net.rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json()) as any).result;
  let hash = '';
  for (let n = Number(await rpc('eth_blockNumber', [])) - 3, i = 0; !hash && i < 20; i++) hash = (await rpc('eth_getBlockByNumber', [`0x${(n - i).toString(16)}`, false])).transactions[0] ?? '';
  const e = await call('explain_transaction', { hash });
  assert.match(e.status, /^(success|failed)$/);
  assert.ok(e.summary.length > 10 && e.block > 0 && e.final !== undefined);
  assert.equal((await call('explain_transaction', { hash: `0x${'11'.repeat(32)}` })).status, 'not_found');
});

test('get_validators', async () => {
  const v = await call('get_validators', { limit: 3 });
  assert.equal(v.validators.length, 3);
  assert.ok(v.counts.active > 0 && v.active_stake_pct > 66 && v.blocks_not_final_yet < 50);
  const one = await call('get_validators', { address: v.validators[0].identity });
  assert.equal(one.matching, 1);
});

test('search_docs, read_docs', async () => {
  const s = await call('search_docs', { query: 'price scale order book' });
  assert.ok(s.results.length > 0);
  const page = await call('read_docs', { page: s.results[0].page });
  assert.ok(JSON.stringify(page).length > 500);
  assert.match(await refused('read_docs', { page: '/no/such/page/' }), /page/i);
});

test('prepare_*: unsigned transactions that the live node would accept, nothing sent', async () => {
  const a = await call('get_account', { address: trader, fills: 0 });
  const b = await call('get_order_book', { market: 'MRSN', depth: 1 });
  const p = await call('prepare_order', { from: trader, market: 'MRSN', side: 'buy', price_usd: Number((b.mark_usd * 0.95).toFixed(2)), size: 1, post_only: true });
  assert.ok(p.checks.every((c: any) => c.result !== undefined));
  if (a.collateral_mrsn > 1_000) assert.equal(p.ready, true, JSON.stringify(p));
  if (p.ready) {
    assert.equal(p.transaction.to, '0x0000000000000000000000000000000000000100');
    assert.equal(p.transaction.chainId, net.chainId);
  }
  const poor = await call('prepare_order', { from: '0x00000000000000000000000000000000000000aa', market: 'BTC', side: 'buy', price_usd: Math.round((await call('get_order_book', { market: 'BTC', depth: 1 })).best_bid_usd), size: 1 });
  assert.equal(poor.ready, false);
  assert.equal(poor.transaction, undefined);
  const g = await call('prepare_trading_key', { owner: trader, agent: '0x00000000000000000000000000000000000000ab', hours: 24 });
  assert.equal(g.ready, true, JSON.stringify(g));
  assert.equal((await call('prepare_cancel', { from: trader, order_id: 1 })).ready, false);
  assert.match(await refused('prepare_order', { from: trader, market: 'NOPE', side: 'buy', price_usd: 1, size: 1 }), /no market/);
});

test('signing is off without a key, and every tool of the list was called', async () => {
  const s = await call('signing_status');
  assert.equal(s.signing, 'off');
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).filter((n) => !used.has(n)), []);
  assert.ok(!tools.some((t) => t.name === 'place_order' || t.name === 'cancel_order'));
  assert.ok(tools.every((t) => t.annotations?.readOnlyHint === true && (t.description?.length ?? 0) > 80));
});
