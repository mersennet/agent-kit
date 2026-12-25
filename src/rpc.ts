import { ToolError } from './errors.ts';

/** An error the node answered. Code 3 is a reverted call, with the revert bytes in `data`. */
export class RpcError extends Error {
  readonly code: number;
  readonly data: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = 'RpcError';
    this.code = code;
    this.data = data;
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Spreads calls out so one server never gets near the public limits. Callers wait their turn, up to `maxWaitMs`. */
export class Pace {
  private next = 0;
  private readonly gapMs: number;
  private readonly burst: number;
  private readonly maxWaitMs: number;

  constructor(perSecond: number, burst: number, maxWaitMs = 8_000) {
    this.gapMs = 1000 / perSecond;
    this.burst = burst;
    this.maxWaitMs = maxWaitMs;
  }

  async take(): Promise<void> {
    const now = Date.now();
    this.next = Math.max(this.next, now - this.gapMs * this.burst);
    const wait = this.next + this.gapMs - now;
    if (wait > this.maxWaitMs) throw new ToolError('this server is busy', 'Try again in a few seconds.');
    this.next += this.gapMs;
    if (wait > 0) await sleep(wait);
  }
}

/** Answers kept for a moment, so many questions about the same thing cost one call. */
export class Cache {
  private readonly items = new Map<string, { until: number; value: Promise<unknown> }>();

  get<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
    const now = Date.now();
    const hit = this.items.get(key);
    if (hit && hit.until > now) return hit.value as Promise<T>;
    if (this.items.size > 500) {
      for (const [k, v] of this.items) if (v.until <= now) this.items.delete(k);
      if (this.items.size > 500) this.items.clear();
    }
    const value = load();
    this.items.set(key, { until: now + ttlMs, value });
    value.catch(() => {
      if (this.items.get(key)?.value === value) this.items.delete(key);
    });
    return value;
  }
}

const MAX_BODY = 8 * 1024 * 1024;

export async function readBody(res: Response, max = MAX_BODY): Promise<string> {
  let size = 0;
  const chunks: Uint8Array[] = [];
  for await (const chunk of res.body ?? []) {
    size += (chunk as Uint8Array).length;
    if (size > max) throw new ToolError('the answer is too large');
    chunks.push(chunk as Uint8Array);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export class Rpc {
  readonly url: string;
  readonly cache = new Cache();
  private readonly pace = new Pace(25, 25);
  private readonly timeoutMs: number;
  private id = 0;

  constructor(url: string, timeoutMs = 10_000) {
    this.url = url;
    this.timeoutMs = timeoutMs;
  }

  /** One JSON-RPC call. Reads are tried again after a rate limit or a network hiccup; a sent transaction never is. */
  async call<T = unknown>(method: string, params: unknown[] = []): Promise<T> {
    const tries = method === 'eth_sendRawTransaction' ? 1 : 3;
    for (let attempt = 1; ; attempt++) {
      await this.pace.take();
      try {
        const res = await fetch(this.url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: ++this.id, method, params }),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if ((res.status === 429 || res.status >= 500) && attempt < tries) {
          await res.body?.cancel();
          await sleep(attempt * 1000);
          continue;
        }
        const text = await readBody(res);
        let json: { result?: T; error?: { code: number; message: string; data?: unknown } };
        try {
          json = JSON.parse(text);
        } catch {
          throw new ToolError(`the node answered HTTP ${res.status} without JSON`, 'Try again in a few seconds.');
        }
        if (json.error) throw new RpcError(json.error.code, String(json.error.message), json.error.data);
        return json.result as T;
      } catch (e) {
        if (e instanceof RpcError || e instanceof ToolError) throw e;
        if (attempt >= tries) {
          throw new ToolError(`the node did not answer (${(e as Error).name})`, 'Check https://status.mersennet.com or try again.');
        }
        await sleep(attempt * 500);
      }
    }
  }
}

/** The trade API: 600 requests a minute per address; this client stays under 5 a second. */
export class Api {
  readonly url: string;
  readonly cache = new Cache();
  private readonly pace = new Pace(5, 10);

  constructor(url: string) {
    this.url = url;
  }

  async get<T = unknown>(path: string, ttlMs = 2_000): Promise<T> {
    return this.cache.get(path, ttlMs, async () => {
      for (let attempt = 1; ; attempt++) {
        await this.pace.take();
        try {
          const res = await fetch(`${this.url}${path}`, { signal: AbortSignal.timeout(10_000) });
          const text = await readBody(res);
          if (res.ok) return JSON.parse(text) as T;
          if (res.status < 500 || attempt >= 2) {
            throw new ToolError(`the trade API answered HTTP ${res.status}`, res.status === 429 ? 'Wait a minute.' : undefined);
          }
        } catch (e) {
          if (e instanceof ToolError) throw e;
          if (attempt >= 2) {
            throw new ToolError(`the trade API did not answer (${(e as Error).name})`, 'Try again in a few seconds.');
          }
        }
        await sleep(500);
      }
    });
  }
}
