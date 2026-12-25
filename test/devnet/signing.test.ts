/**
 * Real signatures against a node on this computer. Never against a public network.
 *
 *   MERSENNET_NETWORK=<chain id> MERSENNET_RPC_URL=http://127.0.0.1:<port> \
 *   OWNER_KEY=0x.. OTHER_KEY=0x.. npm run test:devnet
 *
 * OWNER_KEY and OTHER_KEY are two funded wallets of that devnet.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createPublicClient, createWalletClient, defineChain, http, parseAbi, parseEther, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

const root = fileURLToPath(new URL('../..', import.meta.url));
const rpcUrl = process.env.MERSENNET_RPC_URL ?? '';
if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(rpcUrl)) throw new Error('MERSENNET_RPC_URL must be a node on this computer');
const chainId = Number(process.env.MERSENNET_NETWORK);
const chain = defineChain({ id: chainId, name: 'devnet', nativeCurrency: { name: 'MRSN', symbol: 'MRSN', decimals: 18 }, rpcUrls: { default: { http: [rpcUrl] } } });
const node = createPublicClient({ chain, transport: http() });
const wallet = (key: string) => createWalletClient({ account: privateKeyToAccount(key as Hex), chain, transport: http() });
const owner = wallet(process.env.OWNER_KEY!);
const other = wallet(process.env.OTHER_KEY!);
const tradingKey = generatePrivateKey();
const trader = privateKeyToAccount(tradingKey).address;

const book = '0x0000000000000000000000000000000000000100';
const abi = parseAbi(['function depositCollateral(uint256) returns (bool)', 'function placeOrder(uint64,bool,uint256,uint256,uint8) returns (uint256,uint256,uint256)', 'function cancelOrder(uint256) returns (bool)']);
type Wallet = typeof owner;
const mined = async (hash: Hex) => node.waitForTransactionReceipt({ hash, pollingInterval: 500, timeout: 60_000 });
const act = async (w: Wallet, functionName: any, args: any) => {
  const r = await mined(await w.writeContract({ address: book, abi, functionName, args, gas: 150_000n } as any));
  assert.equal(r.status, 'success', functionName);
  return r;
};

const servers: Client[] = [];
const server = async (env: Record<string, string> = {}, state = mkdtempSync(join(tmpdir(), 'mcp-devnet-'))) => {
  const client = new Client({ name: 'devnet-test', version: '0' });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [join(root, 'dist/cli.js')],
    env: { PATH: process.env.PATH!, MERSENNET_NETWORK: String(chainId), MERSENNET_RPC_URL: rpcUrl, MERSENNET_API_URL: 'http://127.0.0.1:9', MERSENNET_STATE_DIR: state, ...env },
  }));
  servers.push(client);
  return async (name: string, args: Record<string, unknown> = {}): Promise<any> => {
    const r = await client.callTool({ name, arguments: args });
    const text = (r.content as any)[0].text;
    assert.ok(!text.toLowerCase().includes(tradingKey.slice(2)), 'the key is not in an answer');
    return { ...JSON.parse(text), isError: r.isError ?? false };
  };
};
const signing = { MERSENNET_AGENT_KEY: tradingKey, MERSENNET_ALLOWED_MARKETS: 'MRSN', MERSENNET_MAX_ORDER_MRSN: '500', MERSENNET_MAX_ORDERS_PER_HOUR: '4' };

let markUsd = 0;
before(async () => {
  assert.equal(await node.getChainId(), chainId);
  await act(owner, 'depositCollateral', [5_000n]);
  await act(other, 'depositCollateral', [5_000n]);
  const read = await server();
  const m = (await read('list_markets')).markets.find((x: any) => x.id === 1);
  markUsd = m.mark_usd ?? m.last_trade_usd ?? 115;
  // A small book from the other wallet: one bid and one offer around the mark.
  const at = (f: number) => BigInt(Math.round(markUsd * f * 100));
  await act(other, 'placeOrder', [1n, true, at(0.995), 5n, 0]);
  await act(other, 'placeOrder', [1n, false, at(1.005), 5n, 0]);
}, { timeout: 90_000 });
after(async () => {
  for (const s of servers) await s.close();
});

test('a key that is no trading key yet is refused', { timeout: 60_000 }, async () => {
  const call = await server(signing);
  assert.equal((await call('signing_status')).signing, 'refused');
  const r = await call('place_order', { market: 'MRSN', side: 'buy', price_usd: Number((markUsd * 0.95).toFixed(2)), size: 1 });
  assert.ok(r.isError && /not a trading key/.test(r.error), JSON.stringify(r));
});

test('prepare_trading_key: the unsigned transaction works when the owner signs it as it is', { timeout: 60_000 }, async () => {
  await mined(await owner.sendTransaction({ to: trader, value: parseEther('0.5') }));
  const call = await server();
  const p = await call('prepare_trading_key', { owner: owner.account.address, agent: trader, hours: 1 });
  assert.equal(p.ready, true, JSON.stringify(p));
  const t = p.transaction;
  const r = await mined(await owner.sendTransaction({ to: t.to, data: t.data, value: BigInt(t.value), gas: BigInt(t.gas), maxFeePerGas: BigInt(t.maxFeePerGas), maxPriorityFeePerGas: BigInt(t.maxPriorityFeePerGas) }));
  assert.equal(r.status, 'success');
  const e = await call('explain_transaction', { hash: r.transactionHash });
  assert.match(e.summary, /trading key|place and cancel orders/i);
  assert.equal((await call('get_account', { address: trader, fills: 0 })).address, owner.account.address);
});

test('place, see and cancel an order with the trading key; limits hold', { timeout: 110_000 }, async () => {
  const state = mkdtempSync(join(tmpdir(), 'mcp-devnet-'));
  const call = await server(signing, state);
  const s = await call('signing_status');
  assert.deepEqual([s.signing, s.trades_for, s.orders_left_this_hour], ['on', owner.account.address, 4]);

  const low = Number((markUsd * 0.95).toFixed(2));
  const placed = await call('place_order', { market: 'MRSN', side: 'buy', price_usd: low, size: 2, post_only: true });
  assert.equal(placed.sent, 'yes', JSON.stringify(placed));
  const id = placed.result.order.order_id;
  assert.ok(id && placed.result.order.resting === 2, JSON.stringify(placed));
  const open = (await call('get_account', { address: owner.account.address, fills: 0 })).open_orders;
  assert.ok(open.some((o: any) => o.order_id === id && o.price_usd === low));

  const cancelled = await call('cancel_order', { order_id: id });
  assert.equal(cancelled.result.cancelled, true, JSON.stringify(cancelled));
  assert.match((await call('cancel_order', { order_id: id })).error, /no open order/);

  const filled = await call('place_order', { market: 1, side: 'buy', price_usd: Number((markUsd * 1.01).toFixed(2)), size: 1, time_in_force: 'ioc' });
  assert.equal(filled.result.order.filled, 1, JSON.stringify(filled));
  assert.equal((await call('get_account', { address: trader, fills: 0 })).positions.find((x: any) => x.market_id === 1).size, 1);

  assert.match((await call('place_order', { market: 'BTC', side: 'buy', price_usd: 50_000, size: 1 })).error, /not in your allowed markets|price step/);
  assert.match((await call('place_order', { market: 1, side: 'buy', price_usd: low, size: 40 })).error, /above your limit of 500/);
  // Two orders were placed; two are left, also for a second session of the same key.
  const second = await server(signing, state);
  assert.equal((await second('signing_status')).orders_left_this_hour, 2);
});

test('a transaction that failed is explained with the reason', { timeout: 60_000 }, async () => {
  const hash = await other.writeContract({ address: book, abi, functionName: 'placeOrder', args: [1n, true, BigInt(Math.round(markUsd * 100)), 1_000_000n, 0], gas: 150_000n });
  assert.equal((await mined(hash)).status, 'reverted');
  const e = await (await server())('explain_transaction', { hash });
  assert.equal(e.status, 'failed');
  assert.match(JSON.stringify(e), /insufficient collateral/);
});

test('a key with more than fee money is refused', { timeout: 60_000 }, async () => {
  await mined(await owner.sendTransaction({ to: trader, value: parseEther('10') }));
  const s = await (await server(signing))('signing_status');
  assert.equal(s.signing, 'refused');
  assert.match(s.problems.join(), /holds 10\./);
});

const bot = (env: Record<string, string>, stopAfter?: RegExp) =>
  new Promise<{ code: number | null; out: string }>((resolve) => {
    const p = spawn(process.execPath, [join(root, 'examples/bot/bot.ts')], { env: { PATH: process.env.PATH, RPC_URL: rpcUrl, CHAIN_ID: String(chainId), ...env } });
    let out = '';
    const take = (c: Buffer) => {
      out += c;
      if (stopAfter?.test(out)) {
        stopAfter = undefined;
        p.kill('SIGINT');
      }
    };
    p.stdout.on('data', take);
    p.stderr.on('data', take);
    p.on('exit', (code) => resolve({ code, out }));
  });
const openCount = async () => ((await node.request({ method: 'mersennet_orders_getOpenOrders' as any, params: [owner.account.address] as any })) as any[]).length;

test('the example bot places, watches and cancels, also when it is stopped early', { timeout: 110_000 }, async () => {
  const start = await openCount();
  const dry = await bot({ ACCOUNT: owner.account.address });
  assert.equal(dry.code, 0, dry.out);
  assert.match(dry.out, /Nothing was sent/);
  assert.equal(await openCount(), start);
  const full = await bot({ SEND: '1', TRADING_KEY: tradingKey, WATCH_SECONDS: '6' });
  assert.equal(full.code, 0, full.out);
  assert.match(full.out, /waits on the book[\s\S]*is cancelled/);
  const early = await bot({ SEND: '1', TRADING_KEY: tradingKey, WATCH_SECONDS: '600' }, /waits on the book/);
  assert.equal(early.code, 0, early.out);
  assert.match(early.out, /is cancelled/);
  assert.equal(await openCount(), start, 'nothing is left on the book');
  const wrong = await bot({ SEND: '1', TRADING_KEY: generatePrivateKey() });
  assert.equal(wrong.code, 1);
  assert.match(wrong.out, /no running permission/);
});

test('the examples of the facts page that send do work', { timeout: 110_000 }, () => {
  const file = process.env.AGENTS_FILE ?? 'AGENTS.md';
  const r = spawnSync(process.execPath, ['scripts/run-agents-md.ts', file, '--devnet'], {
    cwd: root, encoding: 'utf8', timeout: 100_000,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, PYTHON: process.env.PYTHON ?? 'python3', RPC_URL: rpcUrl, TRADING_KEY: tradingKey, OWNER: owner.account.address, OWNER_KEY: process.env.OWNER_KEY! },
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  console.log(r.stdout.trim());
});
