import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Market } from '../../src/chain.ts';
import { OrderCount, checkOrder, parseLimits } from '../../src/limits.ts';
import { TEST_ADDRESS, goodEnv, tempDir } from './mock.ts';

const market = (id: number, symbol: string, listed = true) => ({ id, symbol, listed }) as Market;

test('every limit is required', () => {
  for (const name of ['MERSENNET_ALLOWED_MARKETS', 'MERSENNET_MAX_ORDER_MRSN', 'MERSENNET_MAX_ORDERS_PER_HOUR']) {
    assert.throws(() => parseLimits(goodEnv({ [name]: undefined })), new RegExp(name));
    assert.throws(() => parseLimits(goodEnv({ [name]: ' ' })), new RegExp(name));
  }
});

test('limits that are not plain whole numbers are refused', () => {
  for (const v of ['0', '-1', '1.5', '1e9', 'unlimited', '99999999999999']) {
    assert.throws(() => parseLimits(goodEnv({ MERSENNET_MAX_ORDER_MRSN: v })), v);
    assert.throws(() => parseLimits(goodEnv({ MERSENNET_MAX_ORDERS_PER_HOUR: v })), v);
  }
  for (const v of ['*', ',', 'BTC;ETH']) assert.throws(() => parseLimits(goodEnv({ MERSENNET_ALLOWED_MARKETS: v })), v);
});

test('only named markets and small enough orders pass', () => {
  const l = parseLimits(goodEnv());
  checkOrder(l, market(1, 'MRSN'), 500n);
  checkOrder(l, market(2, 'BTC'), 1n);
  assert.throws(() => checkOrder(l, market(3, 'ETH'), 1n), /not in your allowed markets/);
  assert.throws(() => checkOrder(l, market(1, 'MRSN'), 501n), /above your limit of 500/);
  assert.throws(() => checkOrder(l, market(9, 'MRSN', false), 1n), /not in your allowed markets/, 'a user-made market cannot borrow a listed name');
});

test('orders per hour: counted across sessions, free again after an hour', () => {
  const dir = tempDir();
  let now = 1_800_000_000_000;
  const open = () => new OrderCount(TEST_ADDRESS, 1, dir, () => now);
  open().take(2);
  now += 60_000;
  open().take(2);
  assert.equal(open().used(), 2);
  assert.throws(() => open().take(2), (e: any) => /limit of 2 orders an hour/.test(e.message) && /about 59 minutes/.test(e.hint));
  now += 59 * 60_000 + 1;
  open().take(2);
  assert.equal(open().used(), 2, 'the first one left the hour, the second did not');
});

test('moving the clock back does not free places', () => {
  const dir = tempDir();
  let now = 1_800_000_000_000;
  const c = new OrderCount(TEST_ADDRESS, 1, dir, () => now);
  c.take(1);
  now -= 5 * 3_600_000;
  assert.throws(() => c.take(1), /limit of 1/);
});

test('a damaged count file stops signing, and the file holds times only', () => {
  const dir = tempDir();
  const c = new OrderCount(TEST_ADDRESS, 1, dir);
  c.take(5);
  const file = join(dir, readdirSync(dir)[0]!);
  assert.match(readFileSync(file, 'utf8'), /^\[\d+\]$/);
  writeFileSync(file, '{"oops":1}');
  assert.throws(() => c.take(5), /damaged/);
});

test('a lock left by a crash does not block for ever', () => {
  const dir = tempDir();
  const c = new OrderCount(TEST_ADDRESS, 1, dir);
  c.take(5);
  const lock = `${join(dir, readdirSync(dir)[0]!)}.lock`;
  writeFileSync(lock, '');
  const old = Date.now() / 1000 - 60;
  utimesSync(lock, old, old);
  c.take(5);
  assert.equal(c.used(), 2);
  assert.equal(existsSync(lock), false);
});
