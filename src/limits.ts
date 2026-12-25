import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ToolError } from './errors.ts';
import type { Market } from './chain.ts';

/** What the owner of the key allows. All three are required: without them nothing is signed. */
export type Limits = { markets: string[]; maxOrderMrsn: bigint; maxOrdersPerHour: number };

export const LIMIT_ENV = ['MERSENNET_ALLOWED_MARKETS', 'MERSENNET_MAX_ORDER_MRSN', 'MERSENNET_MAX_ORDERS_PER_HOUR'] as const;

export function parseLimits(env: Record<string, string | undefined>): Limits {
  const missing = LIMIT_ENV.filter((k) => !env[k]?.trim());
  if (missing.length) throw new ToolError(`signing is off: set ${missing.join(', ')}`);
  const markets = env.MERSENNET_ALLOWED_MARKETS!.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
  if (!markets.length || markets.some((m) => !/^[A-Z0-9]{1,16}$/.test(m))) {
    throw new ToolError('signing is off: MERSENNET_ALLOWED_MARKETS must name markets, for example "MRSN,ARB" or "1,5" (there is no "all")');
  }
  const whole = (name: (typeof LIMIT_ENV)[number], max: number) => {
    const v = env[name]!.trim();
    if (!/^\d{1,12}$/.test(v) || Number(v) < 1 || Number(v) > max) throw new ToolError(`signing is off: ${name} must be a whole number from 1 to ${max}`);
    return Number(v);
  };
  return {
    markets,
    maxOrderMrsn: BigInt(whole('MERSENNET_MAX_ORDER_MRSN', 1_000_000_000)),
    maxOrdersPerHour: whole('MERSENNET_MAX_ORDERS_PER_HOUR', 3_600),
  };
}

/** A market is allowed by its id, or by its symbol when it is a listed one. */
export function checkOrder(limits: Limits, market: Market, notional: bigint): void {
  const allowed = limits.markets.includes(String(market.id)) || (market.listed && limits.markets.includes(market.symbol.toUpperCase()));
  if (!allowed) throw new ToolError(`market ${market.id} is not in your allowed markets (${limits.markets.join(', ')})`, 'The owner of the key sets MERSENNET_ALLOWED_MARKETS. Do not try to work around it.');
  if (notional > limits.maxOrderMrsn) {
    throw new ToolError(`this order is worth ${notional} MRSN, above your limit of ${limits.maxOrderMrsn} MRSN per order`, 'Make the order smaller. The owner of the key sets MERSENNET_MAX_ORDER_MRSN. Do not split an order to get around the limit.');
  }
}

const HOUR = 3_600_000;

/**
 * Orders of the last hour, kept in a small file so that a restart or a second
 * session of the same key does not start the count again. It holds times only.
 */
export class OrderCount {
  private readonly file: string;
  private readonly now: () => number;

  constructor(address: string, chainId: number, dir = stateDir(), now: () => number = Date.now) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.file = join(dir, `${chainId}-${address.toLowerCase()}.json`);
    this.now = now;
  }

  private read(): number[] {
    let text: string;
    try {
      text = readFileSync(this.file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw new ToolError('the order count file cannot be read, so nothing is signed', this.file);
    }
    try {
      const list = JSON.parse(text) as unknown;
      if (!Array.isArray(list) || list.some((t) => typeof t !== 'number')) throw new Error('shape');
      // A time in the future (the clock was moved) counts as now.
      return (list as number[]).map((t) => Math.min(t, this.now())).filter((t) => t > this.now() - HOUR);
    } catch {
      throw new ToolError('the order count file is damaged, so nothing is signed', `Look at ${this.file} and delete it if that is fine with you.`);
    }
  }

  used(): number {
    return this.read().length;
  }

  /** Take one place in this hour, or refuse. Counted before signing, so a failed send still counts. */
  take(max: number): void {
    const lock = `${this.file}.lock`;
    this.acquire(lock);
    try {
      const list = this.read();
      if (list.length >= max) {
        const wait = Math.ceil((Math.min(...list) + HOUR - this.now()) / 60_000);
        throw new ToolError(`the limit of ${max} orders an hour is reached`, `The next place opens in about ${wait} minutes. The owner of the key sets MERSENNET_MAX_ORDERS_PER_HOUR.`);
      }
      writeFileSync(`${this.file}.new`, JSON.stringify([...list, this.now()]), { mode: 0o600 });
      renameSync(`${this.file}.new`, this.file);
    } finally {
      rmSync(lock, { force: true });
    }
  }

  private acquire(lock: string): void {
    for (let i = 0; i < 100; i++) {
      try {
        closeSync(openSync(lock, 'wx', 0o600));
        return;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw new ToolError('the order count file cannot be written, so nothing is signed', this.file);
        try {
          // A lock left behind by a crash: the work under it takes milliseconds.
          if (Date.now() - statSync(lock).mtimeMs > 10_000) rmSync(lock, { force: true });
        } catch {
          // gone already
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
    }
    throw new ToolError('another session is using this key right now', 'Try again.');
  }
}

export function stateDir(env: Record<string, string | undefined> = process.env): string {
  return env.MERSENNET_STATE_DIR || join(env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'mersennet-mcp');
}
