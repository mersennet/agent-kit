/** Starts the built server over HTTP on localhost and calls every read tool against the public network. */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const cli = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));
let child: ChildProcess;
let base = '';
before(async () => {
  child = spawn(process.execPath, [cli, '--http', '0'], { env: { PATH: process.env.PATH, ...(process.env.MERSENNET_NETWORK ? { MERSENNET_NETWORK: process.env.MERSENNET_NETWORK } : {}) }, stdio: ['ignore', 'ignore', 'pipe'] });
  base = await new Promise<string>((resolve, reject) => {
    let text = '';
    child.stderr!.on('data', (c) => {
      text += c;
      const m = /(http:\/\/127\.0\.0\.1:\d+)\/mcp/.exec(text);
      if (m) resolve(m[1]!);
    });
    child.on('exit', () => reject(new Error(text)));
  });
});
after(() => child.kill());

test('health', async () => {
  const r = await fetch(`${base}/health`);
  assert.equal(r.status, 200);
  const h = (await r.json()) as any;
  assert.ok(h.ok && h.node.block > 0);
});

test('every read tool answers over HTTP; there are no other tools', async () => {
  const client = new Client({ name: 'live-test', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
  const args: Record<string, Record<string, unknown>> = {
    search_docs: { query: 'faucet' },
    read_docs: { page: '/architecture/order-book/' },
    get_network: {},
    list_markets: {},
    get_order_book: { market: 'BTC' },
    get_trades: { market: 'BTC', limit: 3 },
    get_candles: { market: 'BTC', limit: 3 },
    get_account: { address: '0x00000000000000000000000000000000000000aa' },
    explain_transaction: { hash: `0x${'11'.repeat(32)}` },
    get_validators: { limit: 1 },
  };
  assert.deepEqual((await client.listTools()).tools.map((t) => t.name).sort(), Object.keys(args).sort());
  for (const [name, a] of Object.entries(args)) {
    const r = await client.callTool({ name, arguments: a });
    assert.ok(!r.isError, `${name}: ${JSON.stringify(r.content)}`);
  }
  await client.close();
});
