import { ToolError } from './errors.ts';

export const WEI = 10n ** 18n;
/** Largest order size and chain price this kit builds. Far above any real order on the testnet. */
export const MAX_AMOUNT = 1_000_000_000_000n;

/** A decimal as digits x 10^-decimals. Exact: no floating point. */
export function parseDecimal(input: string | number, what = 'number'): { digits: bigint; decimals: number } {
  const s = String(input).trim();
  const m = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d{1,2}))?$/i.exec(s);
  if (!m) throw new ToolError(`${what} must be a plain positive number, got "${s.slice(0, 40)}"`);
  const frac = m[2] ?? '';
  let digits = BigInt(m[1]! + frac);
  let decimals = frac.length - Number(m[3] ?? 0);
  if (decimals < 0) {
    digits *= 10n ** BigInt(-decimals);
    decimals = 0;
  }
  while (decimals > 0 && digits % 10n === 0n) {
    digits /= 10n;
    decimals--;
  }
  return { digits, decimals };
}

/** Exact decimal string of n / scale (scale is a power of ten on every market; anything else is rounded to 12 places). */
export function ratio(n: bigint, scale: bigint): string {
  if (n < 0n) return `-${ratio(-n, scale)}`;
  const int = n / scale;
  let rest = n % scale;
  if (rest === 0n) return int.toString();
  let frac = '';
  for (let i = 0; i < 18 && rest > 0n; i++) {
    rest *= 10n;
    frac += (rest / scale).toString();
    rest %= scale;
  }
  return `${int}.${frac.replace(/0+$/, '')}`;
}

/** Chain price to USD, as a JSON number. */
export function priceToUsd(chainPrice: bigint, priceScale: number): number {
  return Number(ratio(chainPrice, BigInt(priceScale)));
}

/**
 * USD price to the integer the chain uses (USD price x priceScale). Never rounds
 * silently: a price between two ticks is an error that names both neighbours.
 */
export function usdToChainPrice(usd: string | number, priceScale: number, tick: bigint): bigint {
  const { digits, decimals } = parseDecimal(usd, 'price');
  const scaled = digits * BigInt(priceScale);
  const unit = 10n ** BigInt(decimals) * tick;
  if (scaled === 0n) throw new ToolError('price must be greater than 0');
  if (scaled % unit !== 0n) {
    const below = (scaled / unit) * tick;
    const near = [below, below + tick].filter((p) => p > 0n).map((p) => ratio(p, BigInt(priceScale)));
    throw new ToolError(
      `price ${String(usd)} is not on this market's price step of ${ratio(tick, BigInt(priceScale))} USD`,
      `Use ${near.join(' or ')}.`,
    );
  }
  const price = scaled / 10n ** BigInt(decimals);
  if (price > MAX_AMOUNT) throw new ToolError('price is out of range');
  return price;
}

/** Order size: whole units of the base asset, a multiple of the lot. */
export function parseSize(size: string | number, lot: bigint): bigint {
  const { digits, decimals } = parseDecimal(size, 'size');
  if (digits === 0n) throw new ToolError('size must be greater than 0');
  if (decimals > 0) {
    throw new ToolError(
      `size ${String(size)} is not a whole number`,
      'Sizes are whole units of the base asset: 1 on the BTC market is one BTC. Use a cheaper market for a smaller order.',
    );
  }
  if (digits % lot !== 0n) throw new ToolError(`size must be a multiple of the lot, ${lot}`);
  if (digits > MAX_AMOUNT) throw new ToolError('size is out of range');
  return digits;
}

/** Value of an order in MRSN of collateral (1 USD of notional counts as 1 MRSN). Rounded up. */
export function notionalUp(chainPrice: bigint, size: bigint, priceScale: number): bigint {
  const scale = BigInt(priceScale);
  return (chainPrice * size + scale - 1n) / scale;
}

/** Collateral the chain asks for: `bps` of the notional, rounded up. */
export function marginUp(notional: bigint, bps: number): bigint {
  return (notional * BigInt(bps) + 9_999n) / 10_000n;
}

/** Wei to a decimal MRSN string, cut to `places`. */
export function weiToMrsn(wei: bigint, places = 6): string {
  const [int, frac = ''] = ratio(wei, WEI).split('.');
  const f = frac.slice(0, places).replace(/0+$/, '');
  return f ? `${int}.${f}` : int!;
}

/** Decimal MRSN to wei. */
export function mrsnToWei(mrsn: string | number, what = 'amount'): bigint {
  const { digits, decimals } = parseDecimal(mrsn, what);
  if (decimals > 18) throw new ToolError(`${what} has more than 18 decimals`);
  return digits * 10n ** BigInt(18 - decimals);
}

/** JSON-RPC quantities arrive as 0x hex; a few signed fields arrive as decimal strings. */
export function toBig(v: unknown): bigint {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number' && Number.isSafeInteger(v)) return BigInt(v);
  if (typeof v === 'string' && /^(0x[0-9a-f]+|-?\d+)$/i.test(v)) return BigInt(v);
  if (v === '0x') return 0n;
  throw new Error(`not a number: ${String(v).slice(0, 40)}`);
}

export const toHex = (v: bigint | number): string => `0x${BigInt(v).toString(16)}`;
