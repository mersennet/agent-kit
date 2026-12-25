import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { version } from './network.ts';
import { buildServer, type Context } from './server.ts';

export type HttpOptions = {
  /** Largest request body in bytes. */
  maxBody: number;
  /** Requests a minute per client address, and how many of them may come at once. */
  perMinute: number;
  burst: number;
  /** Requests worked on at the same time, for all clients together. */
  maxActive: number;
  /** Host header values that are accepted (without port). Protects a local server from web pages. */
  allowedHosts: string[];
  /** Web pages that may call this server; empty = none. Programs send no Origin and are not affected. */
  allowedOrigins: string[];
  /** Header with the client address when a proxy of ours stands in front, for example cf-connecting-ip. */
  clientIpHeader?: string;
};

export const HTTP_DEFAULTS: HttpOptions = {
  maxBody: 64 * 1024,
  perMinute: 60,
  burst: 20,
  maxActive: 40,
  allowedHosts: ['localhost', '127.0.0.1', '[::1]'],
  allowedOrigins: [],
};

export function httpOptions(env: Record<string, string | undefined> = process.env): HttpOptions {
  const list = (name: string) => (env[name] ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const number = (name: string, fallback: number) => {
    const v = env[name];
    if (!v) return fallback;
    if (!/^\d{1,9}$/.test(v) || Number(v) < 1) throw new Error(`${name} must be a whole number above 0`);
    return Number(v);
  };
  return {
    maxBody: number('MERSENNET_HTTP_MAX_BODY', HTTP_DEFAULTS.maxBody),
    perMinute: number('MERSENNET_HTTP_PER_MINUTE', HTTP_DEFAULTS.perMinute),
    burst: number('MERSENNET_HTTP_BURST', HTTP_DEFAULTS.burst),
    maxActive: number('MERSENNET_HTTP_MAX_ACTIVE', HTTP_DEFAULTS.maxActive),
    allowedHosts: [...HTTP_DEFAULTS.allowedHosts, ...list('MERSENNET_HTTP_HOSTS')],
    allowedOrigins: list('MERSENNET_HTTP_ORIGINS'),
    clientIpHeader: env.MERSENNET_HTTP_CLIENT_IP_HEADER?.toLowerCase() || undefined,
  };
}

/** Token bucket per client. IPv6 clients are counted by their /64, which one person usually has whole. */
export class RateLimit {
  private readonly seen = new Map<string, { tokens: number; at: number }>();
  private readonly perMs: number;
  private readonly burst: number;

  constructor(perMinute: number, burst: number) {
    this.perMs = perMinute / 60_000;
    this.burst = burst;
  }

  static key(ip: string): string {
    const v4 = ip.replace(/^::ffff:/i, '');
    return v4.includes(':') ? v4.split(':').slice(0, 4).join(':') : v4;
  }

  /** 0 when allowed, otherwise the seconds to wait. */
  take(ip: string, now = Date.now()): number {
    const key = RateLimit.key(ip);
    if (this.seen.size > 10_000) {
      for (const [k, b] of this.seen) if (b.tokens + (now - b.at) * this.perMs >= this.burst) this.seen.delete(k);
      while (this.seen.size > 10_000) this.seen.delete(this.seen.keys().next().value!);
    }
    const b = this.seen.get(key) ?? { tokens: this.burst, at: now };
    b.tokens = Math.min(this.burst, b.tokens + (now - b.at) * this.perMs);
    b.at = now;
    this.seen.set(key, b);
    if (b.tokens < 1) return Math.max(1, Math.ceil((1 - b.tokens) / this.perMs / 1000));
    b.tokens -= 1;
    return 0;
  }
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (res.headersSent) return;
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

const rpcError = (code: number, message: string) => ({ jsonrpc: '2.0', error: { code, message }, id: null });

/** The body as text, or null when it is larger than allowed. */
async function body(req: IncomingMessage, max: number): Promise<string | null> {
  if (Number(req.headers['content-length'] ?? 0) > max) return null;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > max) return null;
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Read-only MCP over streamable HTTP. No sessions, no login, no keys: every
 * request stands alone, so any number of copies can run behind a proxy.
 */
export function createHttpServer(ctx: Context, options: HttpOptions = HTTP_DEFAULTS): Server {
  if (ctx.mode !== 'read' || ctx.signer) throw new Error('the HTTP server offers the read-only tools only');
  const limit = new RateLimit(options.perMinute, options.burst);
  let active = 0;

  const health = async (res: ServerResponse) => {
    const started = Date.now();
    const node = await ctx.chain.rpc.cache
      .get('health', 10_000, async () => ({ chain_id: await ctx.chain.chainId(), block: await ctx.chain.height() }))
      .catch(() => null);
    send(res, node ? 200 : 503, { ok: Boolean(node), version: version(), node: node ?? 'not reachable', active, ms: Date.now() - started });
  };

  const mcp = async (req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== 'POST') return send(res, 405, rpcError(-32000, 'Use POST. This server keeps no sessions.'), { allow: 'POST' });
    const header = options.clientIpHeader ? req.headers[options.clientIpHeader] : undefined;
    const wait = limit.take(String((Array.isArray(header) ? header[0] : header) || req.socket.remoteAddress || 'unknown'));
    if (wait) return send(res, 429, rpcError(-32000, `Too many requests. Try again in ${wait} s.`), { 'retry-after': String(wait) });
    if (active >= options.maxActive) return send(res, 503, rpcError(-32000, 'Busy. Try again in a few seconds.'), { 'retry-after': '3' });
    active++;
    let server: ReturnType<typeof buildServer> | undefined;
    try {
      const text = await body(req, options.maxBody);
      if (text === null) return send(res, 413, rpcError(-32600, `The request is larger than ${options.maxBody} bytes.`), { connection: 'close' });
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return send(res, 400, rpcError(-32700, 'The request is not valid JSON.'));
      }
      if (Array.isArray(parsed)) return send(res, 400, rpcError(-32600, 'Send one message per request.'));
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      server = buildServer(ctx);
      await server.connect(transport);
      await transport.handleRequest(req, res, parsed);
      if (!res.writableEnded) await new Promise<void>((done) => res.once('close', done));
    } finally {
      active--;
      await server?.close().catch(() => undefined);
    }
  };

  const http = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    const host = (req.headers.host ?? '').toLowerCase().replace(/:\d+$/, '');
    const origin = req.headers.origin?.toLowerCase();
    // Any page a person visits can reach a server on their own computer; these two checks stop it.
    if (!options.allowedHosts.includes(host)) return send(res, 403, rpcError(-32000, 'Host not allowed.'));
    if (origin && !options.allowedOrigins.includes(origin)) return send(res, 403, rpcError(-32000, 'Origin not allowed.'));
    if (origin) {
      res.setHeader('access-control-allow-origin', req.headers.origin!);
      res.setHeader('vary', 'origin');
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'access-control-allow-methods': 'POST', 'access-control-allow-headers': 'content-type, accept, mcp-protocol-version', 'access-control-max-age': '600' });
        return res.end();
      }
    }
    const work = path === '/health' && req.method === 'GET' ? health(res) : path === '/mcp' ? mcp(req, res) : Promise.resolve(send(res, 404, { error: 'not found' }));
    work.catch((e: unknown) => {
      process.stderr.write(`mersennet-mcp: ${(e as Error)?.message ?? 'error'}\n`);
      send(res, 500, rpcError(-32603, 'Internal error.'));
    });
  });
  http.requestTimeout = 15_000;
  http.headersTimeout = 10_000;
  http.keepAliveTimeout = 5_000;
  http.maxHeadersCount = 60;
  return http;
}
