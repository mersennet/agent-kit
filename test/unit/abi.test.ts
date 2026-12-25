import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import * as sdk from '@mersennet/sdk';
import { ORDERS_ABI, STAKING_ABI, checksum, decodeCall, decodeRevert, encodeCall, parseAddress } from '../../src/abi.ts';
import { addressOf, rlp, signTx } from '../../src/tx.ts';
import type { UnsignedTx } from '../../src/orders.ts';
import { TEST_ADDRESS, TEST_KEY } from './mock.ts';

const cast = (() => {
  try {
    execFileSync('cast', ['--version'], { stdio: 'pipe' });
    return (...a: string[]) => execFileSync('cast', a, { encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
})();
const skip = cast ? false : 'cast is not installed';
const AGENT = '0x00000000000000000000000000000000000000aa';

test('calldata equals cast calldata', { skip }, () => {
  const cases: Array<[string, unknown[]]> = [
    ['placeOrder', [2, true, 49_440n, 3n, 0]],
    ['placeOrder', [1, false, 11_505n, 1n, 1]],
    ['placeOrderExt', [5, true, 1_070n, 250n, 0, 1, 0]],
    ['placeOrderExt', [5, false, 1_070n, 250n, 0, 0, 6_000_000]],
    ['cancelOrder', [14_315_374n]],
    ['depositCollateral', [100n]],
    ['withdrawCollateral', [100n]],
    ['getPosition', [2]],
    ['getCollateral', []],
    ['getBestBidAsk', [2]],
    ['isLiquidatable', [AGENT]],
    ['setAgent', [AGENT, 5_600_000]],
    ['revokeAgent', [AGENT]],
    ['agentOf', [AGENT]],
  ];
  for (const [name, args] of cases) {
    const fn = ORDERS_ABI.find((f) => f.name === name)!;
    assert.equal(encodeCall(name, args), cast!('calldata', fn.signature, ...args.map(String)), name);
  }
});

test('every selector equals cast sig', { skip }, () => {
  for (const f of [...ORDERS_ABI, ...STAKING_ABI]) assert.equal(f.selector, cast!('sig', f.signature), f.signature);
});

test('calldata equals the published SDK', () => {
  assert.equal(encodeCall('placeOrder', [2, true, 49_440n, 3n, 1]), sdk.encodePlaceOrder(2, true, 49_440n, 3n, 1));
  assert.equal(encodeCall('cancelOrder', [77n]), sdk.encodeCancelOrder(77n));
  assert.equal(encodeCall('setAgent', [AGENT, 5]), sdk.encodeSetAgent(AGENT, 5));
  assert.equal(encodeCall('revokeAgent', [AGENT]), sdk.encodeRevokeAgent(AGENT));
  assert.equal(encodeCall('agentOf', [AGENT]), sdk.encodeAgentOf(AGENT));
});

test('values that do not fit their type are not encoded', () => {
  assert.throws(() => encodeCall('placeOrder', [2, true, -1n, 1n, 0]));
  assert.throws(() => encodeCall('placeOrder', [2, true, 1n, 1n, 256]));
  assert.throws(() => encodeCall('placeOrder', [2n ** 64n, true, 1n, 1n, 0]));
  assert.throws(() => encodeCall('placeOrder', [2, 1, 1n, 1n, 0]));
  assert.throws(() => encodeCall('placeOrder', [2, true, 1n, 1n]));
});

test('a call decodes to the arguments it was built from', () => {
  const d = decodeCall(encodeCall('placeOrder', [2, false, 49_440n, 3n, 2]), ORDERS_ABI)!;
  assert.deepEqual([d.fn.name, d.args], ['placeOrder', { marketId: '2', isBuy: false, price: '49440', size: '3', tif: '2' }]);
  assert.equal(decodeCall('0x12345678', ORDERS_ABI), null);
});

test('addresses: a wrong checksum is caught', () => {
  const good = '0xe77F94c4Bf7D6d2E2371aFdE440a0b9b8a567725';
  assert.equal(parseAddress(good), good.toLowerCase());
  assert.equal(checksum(good.toLowerCase()), good);
  assert.throws(() => parseAddress('0xe77F94c4Bf7D6d2E2371aFdE440a0b9b8a567752'), /length|checksum/);
  assert.throws(() => parseAddress('0x123'));
  assert.throws(() => parseAddress(`${good}00`));
});

test('revert reasons are read, broken ones are not trusted', () => {
  const data = '0x08c379a0' + (32n).toString(16).padStart(64, '0') + (14n).toString(16).padStart(64, '0') + Buffer.from('unknown market').toString('hex').padEnd(64, '0');
  assert.equal(decodeRevert(data), 'unknown market');
  assert.equal(decodeRevert('0x'), null);
  assert.equal(decodeRevert('0x08c379a0' + 'f'.repeat(128)), null);
});

test('RLP of the well-known examples', () => {
  const h = (b: Uint8Array) => Buffer.from(b).toString('hex');
  assert.equal(h(rlp(Buffer.from('dog'))), '83646f67');
  assert.equal(h(rlp([Buffer.from('cat'), Buffer.from('dog')])), 'c88363617483646f67');
  assert.equal(h(rlp(new Uint8Array())), '80');
  assert.equal(h(rlp([])), 'c0');
  assert.equal(h(rlp(Uint8Array.of(0x0f))), '0f');
  assert.equal(h(rlp(Buffer.alloc(56, 1))).slice(0, 4), 'b838');
});

test('a signed transaction equals cast mktx', { skip }, () => {
  const key = Buffer.from(TEST_KEY, 'hex');
  assert.equal(addressOf(key), TEST_ADDRESS);
  for (const nonce of [0, 7, 128, 70_000]) {
    const tx: UnsignedTx = {
      to: '0x0000000000000000000000000000000000000100', data: encodeCall('placeOrder', [1, true, 11_000n, BigInt(nonce + 1), 0]),
      value: '0x0', chainId: 31_337, gas: '0x16c00', maxFeePerGas: '0xee6b2800', maxPriorityFeePerGas: '0x0',
    };
    const expected = cast!('mktx', '--private-key', `0x${TEST_KEY}`, '--chain', '31337', '--nonce', String(nonce), '--gas-limit', String(0x16c00), '--gas-price', String(0xee6b2800), '--priority-gas-price', '0', tx.to, tx.data);
    const signed = signTx(tx, nonce, key);
    assert.equal(signed.raw, expected);
    assert.equal(signed.hash, cast!('keccak', signed.raw));
  }
});
