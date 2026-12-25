import assert from 'node:assert/strict';
import { test } from 'node:test';
import { marginUp, mrsnToWei, notionalUp, parseDecimal, parseSize, priceToUsd, ratio, usdToChainPrice, weiToMrsn } from '../../src/units.ts';

test('a USD price becomes the chain integer exactly', () => {
  assert.equal(usdToChainPrice('115.05', 100, 1n), 11_505n);
  assert.equal(usdToChainPrice(115.05, 100, 1n), 11_505n);
  assert.equal(usdToChainPrice(0.107, 10_000, 1n), 1_070n);
  assert.equal(usdToChainPrice('49440', 1, 10n), 49_440n);
  assert.equal(usdToChainPrice('49440.0', 1, 10n), 49_440n);
  assert.equal(usdToChainPrice(1e-5, 100_000, 1n), 1n, 'exponent form of a small number');
  // 1.15 x 100 is 114.99999999999999 in floating point.
  assert.equal(usdToChainPrice(1.15, 100, 1n), 115n);
});

test('a price between two steps is refused with both neighbours, never rounded', () => {
  assert.throws(() => usdToChainPrice(49_443, 1, 10n), (e: any) => /price step of 10 USD/.test(e.message) && /49440 or 49450/.test(e.hint));
  assert.throws(() => usdToChainPrice('115.055', 100, 1n), (e: any) => /115\.05 or 115\.06/.test(e.hint));
  assert.throws(() => usdToChainPrice('0.00001', 100, 1n), (e: any) => /Use 0\.01\./.test(e.hint));
});

test('prices and sizes that make no sense are refused', () => {
  for (const bad of ['0', '-5', 'NaN', 'Infinity', '', '1,000', '0x10', '1e999', '1 2']) assert.throws(() => usdToChainPrice(bad, 1, 1n), `price ${bad}`);
  for (const bad of [0, -1, 0.5, '1.5', 'one', '1e30', NaN]) assert.throws(() => parseSize(bad, 1n), `size ${bad}`);
  assert.throws(() => parseSize(15, 10n), /lot/);
  assert.equal(parseSize('3', 1n), 3n);
  assert.equal(parseSize('2.0', 1n), 2n);
  assert.throws(() => usdToChainPrice('9999999999999', 1, 1n), /range/);
});

test('order value and margin round up, so a limit is never passed by rounding', () => {
  assert.equal(notionalUp(11_505n, 1n, 100), 116n);
  assert.equal(notionalUp(49_440n, 2n, 1), 98_880n);
  assert.equal(notionalUp(1n, 1n, 10_000), 1n);
  assert.equal(marginUp(116n, 1000), 12n);
  assert.equal(marginUp(100n, 1000), 10n);
});

test('chain integers read back as decimals', () => {
  assert.equal(priceToUsd(11_505n, 100), 115.05);
  assert.equal(priceToUsd(1_070n, 10_000), 0.107);
  assert.equal(ratio(-250n, 100n), '-2.5');
  assert.equal(weiToMrsn(1_500_000_000_000_000_000n), '1.5');
  assert.equal(weiToMrsn(21_000_000_000_000n), '0.000021');
  assert.equal(weiToMrsn(1n), '0');
  assert.equal(weiToMrsn(1n, 18), '0.000000000000000001');
  assert.equal(mrsnToWei('0.5'), 500_000_000_000_000_000n);
  assert.throws(() => mrsnToWei('0.0000000000000000001'));
  assert.deepEqual(parseDecimal('0.50'), { digits: 5n, decimals: 1 });
});
