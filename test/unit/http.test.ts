import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { HTTP_DEFAULTS, RateLimit, createHttpServer, httpOptions } from '../../src/http.ts';
import { createContext } from '../../src/server.ts';
import { TEST_KEY, mockNode } from './mock.ts';

let node: Awaited<ReturnType<typeof mockNode>>;
const servers: Server[] = [];
const start = async (options = {}) => {
  const s = createHttpServer(createContext(node.net, 'read'), { ...HTTP_DEFAULTS, perMinute: 6_000, burst: 1_000, ...options });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  return (s.address() as AddressInfo).port;
};
before(async () => void (node = await mockNode()));
after(async () => {
  for (const s of servers) {
    s.closeAllConnections();
    s.close();
  }
  await node.close();
});

/** Raw request, because fetch does not let a caller set Host. */
const raw = (port: number, opts: { method?: string; path?: string; headers?: Record<string, string>; body?: string }) =>
  new Promise<{ status: number; text: string; headers: Record<string, any> }>((resolve, reject) => {
    const r = request({ port, host: '127.0.0.1', method: opts.method ?? 'POST', path: opts.path ?? '/mcp', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...opts.headers } }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode!, text, headers: res.headers }));
    });
    r.on('error', reject);
    r.end(opts.body);
  });
const list = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });

test('a client reaches the read tools over HTTP, and only those', async () => {
  const port = await start();
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
  const names = (await client.listTools()).tools.map((t) => t.name);
  assert.ok(names.includes('get_order_book'));
  assert.ok(!names.some((n) => /^(prepare|place|cancel|signing)/.test(n)), names.join());
  const r = await client.callTool({ name: 'get_order_book', arguments: { market: 'BTC' } });
  assert.equal((r.structuredContent as any).best_bid_usd, 49_990);
  const denied = await client.callTool({ name: 'place_order', arguments: {} });
  assert.equal(denied.isError, true);
  await client.close();
});

test('health says whether the node answers', async () => {
  const port = await start();
  const r = await raw(port, { method: 'GET', path: '/health' });
  assert.equal(r.status, 200);
  assert.equal(JSON.parse(r.text).node.block, 6_000_000);
});

test('large, broken, batched and wrong requests are turned away', async () => {
  const port = await start({ maxBody: 2_000 });
  assert.equal((await raw(port, { body: 'x'.repeat(3_000) })).status, 413);
  assert.equal((await raw(port, { headers: { 'transfer-encoding': 'chunked' }, body: 'x'.repeat(3_000) })).status, 413);
  assert.equal((await raw(port, { body: '{' })).status, 400);
  assert.equal((await raw(port, { body: `[${list},${list}]` })).status, 400);
  assert.equal((await raw(port, { method: 'GET' })).status, 405);
  assert.equal((await raw(port, { method: 'DELETE' })).status, 405);
  assert.equal((await raw(port, { path: '/other', body: list })).status, 404);
  assert.equal((await raw(port, { body: list })).status, 200);
});

test('a web page cannot use a server on the same computer', async () => {
  const port = await start({ allowedOrigins: ['https://good.example'] });
  assert.equal((await raw(port, { headers: { host: 'evil.example' }, body: list })).status, 403);
  assert.equal((await raw(port, { headers: { origin: 'https://evil.example' }, body: list })).status, 403);
  const good = await raw(port, { headers: { origin: 'https://good.example' }, body: list });
  assert.equal(good.status, 200);
  assert.equal(good.headers['access-control-allow-origin'], 'https://good.example');
  assert.equal((await raw(port, { headers: { host: `localhost:${port}` }, body: list })).status, 200);
});

test('requests per client are limited; the proxy header counts only when it is set up', async () => {
  const port = await start({ perMinute: 1, burst: 3 });
  const codes = [];
  for (let i = 0; i < 4; i++) codes.push((await raw(port, { headers: { 'cf-connecting-ip': `10.0.0.${i}` }, body: list })).status);
  assert.deepEqual(codes, [200, 200, 200, 429]);
  const last = await raw(port, { body: list });
  assert.ok(Number(last.headers['retry-after']) > 0);
  const behind = await start({ perMinute: 1, burst: 1, clientIpHeader: 'cf-connecting-ip' });
  const by = async (ip: string) => (await raw(behind, { headers: { 'cf-connecting-ip': ip }, body: list })).status;
  assert.deepEqual([await by('10.0.0.1'), await by('10.0.0.2'), await by('10.0.0.1')], [200, 200, 429]);
});

test('rate limit: refills with time, counts an IPv6 network once, stays small', () => {
  const l = new RateLimit(60, 2);
  assert.deepEqual([l.take('a', 0), l.take('a', 0), l.take('a', 0)], [0, 0, 1]);
  assert.equal(l.take('a', 1_000), 0);
  assert.equal(RateLimit.key('2001:db8:1:2:3:4:5:6'), RateLimit.key('2001:db8:1:2:ffff::1'));
  assert.equal(RateLimit.key('::ffff:10.0.0.1'), '10.0.0.1');
  for (let i = 0; i < 25_000; i++) l.take(`c${i}`, 2_000);
  assert.ok((l as any).seen.size <= 10_001);
});

test('settings: bad numbers are refused', () => {
  assert.equal(httpOptions({ MERSENNET_HTTP_HOSTS: 'MCP.example.com' }).allowedHosts.at(-1), 'mcp.example.com');
  assert.throws(() => httpOptions({ MERSENNET_HTTP_PER_MINUTE: 'lots' }));
});

test('the HTTP server does not start with a key, and does not print it', async () => {
  const cli = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));
  const r = await new Promise<{ code: unknown; out: string }>((resolve) =>
    execFile(process.execPath, [cli, '--http', '0'], { env: { PATH: process.env.PATH, MERSENNET_AGENT_KEY: TEST_KEY }, timeout: 20_000 }, (e, so, se) => resolve({ code: (e as any)?.code, out: so + se })),
  );
  assert.equal(r.code, 2);
  assert.match(r.out, /never signs/);
  assert.ok(!r.out.includes(TEST_KEY));
});
