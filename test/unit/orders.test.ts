import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { Chain } from '../../src/chain.ts';
import { estimateFill, prepareAgent, prepareCancel, prepareOrder } from '../../src/orders.ts';
import { OWNER, TEST_ADDRESS, mockNode } from './mock.ts';

let node: Awaited<ReturnType<typeof mockNode>>;
let defaults: object;
before(async () => {
  node = await mockNode();
  defaults = { ...node.state };
});
after(() => node.close());
beforeEach(() => Object.assign(node.state, defaults));
const chain = () => new Chain(node.net);
const result = (p: { checks: Array<{ check: string; result: string }> }, name: string) => p.checks.find((c) => c.check === name)?.result;

test('a good order comes back as an unsigned transaction to the order book with no MRSN attached', async () => {
  const p = await prepareOrder(chain(), { from: TEST_ADDRESS, market: 'mrsn', side: 'buy', price_usd: 110, size: 2 });
  assert.equal(p.ready, true);
  assert.equal(p.owner, OWNER, 'a trading key acts for its owner');
  assert.equal(p.notional, 220n);
  assert.deepEqual({ to: p.transaction!.to, value: p.transaction!.value, chainId: p.transaction!.chainId, tip: p.transaction!.maxPriorityFeePerGas }, {
    to: '0x0000000000000000000000000000000000000100', value: '0x0', chainId: node.net.chainId, tip: '0x0',
  });
  assert.ok(!('nonce' in p.transaction!) && !('from' in p.transaction!));
});

test('post-only uses the call with the flag and needs gtc', async () => {
  const p = await prepareOrder(chain(), { from: TEST_ADDRESS, market: 1, side: 'sell', price_usd: 120, size: 1, post_only: true });
  assert.ok(p.transaction!.data.startsWith('0x2c700c15'));
  await assert.rejects(prepareOrder(chain(), { from: TEST_ADDRESS, market: 1, side: 'sell', price_usd: 120, size: 1, post_only: true, time_in_force: 'ioc' }), /needs time_in_force gtc/);
});

test('a price far on the paying side fails, far on the waiting side only warns', async () => {
  const at = async (side: 'buy' | 'sell', price: number) => prepareOrder(chain(), { from: TEST_ADDRESS, market: 1, side, price_usd: price, size: 1 });
  assert.equal(result(await at('buy', 127), 'price against the mark'), 'failed');
  assert.equal(result(await at('sell', 100), 'price against the mark'), 'failed');
  assert.equal(result(await at('buy', 120), 'price against the mark'), 'warning');
  assert.equal(result(await at('buy', 80), 'price against the mark'), 'warning');
  assert.equal(result(await at('buy', 115), 'price against the mark'), 'ok');
  assert.equal((await at('buy', 127)).transaction, undefined, 'no transaction when a check failed');
});

test('too little collateral, a halted market, a refusal of the chain and an empty wallet fail', async () => {
  const p = await prepareOrder(chain(), { from: TEST_ADDRESS, market: 'BTC', side: 'buy', price_usd: 50_000, size: 1 });
  assert.equal(result(p, 'collateral'), 'failed');
  assert.equal(result(await prepareOrder(chain(), { from: TEST_ADDRESS, market: 7, side: 'buy', price_usd: 100, size: 1 }), 'market open'), 'failed');
  node.state.refuse = 'market is halted';
  assert.equal(result(await prepareOrder(chain(), { from: TEST_ADDRESS, market: 1, side: 'buy', price_usd: 115, size: 1 }), 'trial run on the node'), 'failed');
  node.state.refuse = null;
  node.state.balanceMrsn = 0;
  assert.equal(result(await prepareOrder(chain(), { from: TEST_ADDRESS, market: 1, side: 'buy', price_usd: 115, size: 1 }), 'network fee'), 'failed');
  await assert.rejects(prepareOrder(chain(), { from: TEST_ADDRESS, market: 'DOGE', side: 'buy', price_usd: 1, size: 1 }), /no market "DOGE"/);
});

test('fill estimate walks the book inside the limit', () => {
  const book = { bids: [{ price: 99n, size: 5n }], asks: [{ price: 101n, size: 2n }, { price: 103n, size: 2n }, { price: 110n, size: 9n }] };
  assert.deepEqual(estimateFill(book, 'buy', 103n, 10n), { filled: 4n, cost: 408n, left: 6n });
  assert.deepEqual(estimateFill(book, 'buy', 100n, 10n), { filled: 0n, cost: 0n, left: 10n });
  assert.deepEqual(estimateFill(book, 'sell', 99n, 3n), { filled: 3n, cost: 297n, left: 0n });
});

test('cancel: open orders only', async () => {
  const p = await prepareCancel(chain(), { from: TEST_ADDRESS, order_id: '42' });
  assert.equal(p.ready, true);
  assert.ok(p.transaction!.data.endsWith('2a'));
  assert.equal((await prepareCancel(chain(), { from: TEST_ADDRESS, order_id: 41 })).ready, false);
  await assert.rejects(prepareCancel(chain(), { from: TEST_ADDRESS, order_id: '4x' }));
});

test('trading key: always an end date, never the owner itself, never a key of someone else', async () => {
  const fresh = '0x00000000000000000000000000000000000000aa';
  const p = await prepareAgent(chain(), { owner: OWNER, agent: fresh, hours: 24 });
  assert.equal(p.ready, true);
  const until = Number(BigInt(`0x${p.transaction!.data.slice(-64)}`));
  assert.equal(until, 6_000_000 + (24 * 3600) / 2);
  assert.equal(result(await prepareAgent(chain(), { owner: OWNER, agent: OWNER }), 'trading key'), 'failed');
  assert.equal(result(await prepareAgent(chain(), { owner: fresh, agent: TEST_ADDRESS }), 'trading key'), 'failed');
  assert.equal(result(await prepareAgent(chain(), { owner: OWNER, agent: fresh, hours: 24 * 100 }), 'end date'), 'failed');
  const r = await prepareAgent(chain(), { owner: OWNER, agent: TEST_ADDRESS, revoke: true });
  assert.ok(r.ready && r.transaction!.data.startsWith('0x7da6ac0d'));
  assert.equal((await prepareAgent(chain(), { owner: OWNER, agent: fresh, revoke: true })).ready, false);
});
