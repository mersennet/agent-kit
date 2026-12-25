/**
 * Runs the examples of the facts page, taken from the page itself.
 *
 *   node scripts/run-agents-md.ts [file]              the read-only examples, against the network of the page
 *   node scripts/run-agents-md.ts [file] --devnet     the examples that send, against a node on this computer
 *
 * The read-only ones run twice: as an empty address (the chain refuses the trial
 * order and says why) and as a recent trader (the chain would accept it).
 * --devnet needs RPC_URL (a loopback address), TRADING_KEY, OWNER and OWNER_KEY.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const args = process.argv.slice(2);
const devnet = args.includes('--devnet');
const page = readFileSync(resolve(args.find((a) => !a.startsWith('--')) ?? join(root, 'AGENTS.md')), 'utf8');
const blocks = [...page.matchAll(/<!-- run: (read|devnet) (\w+) -->\n```\w+\n([\s\S]*?)\n```/g)].map((m) => ({ mode: m[1]!, lang: m[2]!, code: m[3]! }));
const wanted = blocks.filter((b) => b.mode === (devnet ? 'devnet' : 'read'));
if (!wanted.length) throw new Error('no examples found');

const rpcUrl = process.env.RPC_URL ?? /JSON-RPC \| `([^`]+)`/.exec(page)![1]!;
if (devnet && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(rpcUrl)) throw new Error('--devnet sends transactions: RPC_URL must be a node on this computer');
const rpc = async (method: string, params: unknown[]): Promise<any> =>
  ((await (await fetch(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json()) as any).result;

/** Somebody who traded in the last minutes and has collateral. */
async function trader(): Promise<string | undefined> {
  const head = Number(await rpc('eth_blockNumber', []));
  const events: any[] = await rpc('mersennet_getDomainEvents', [{ fromBlock: `0x${(head - 40).toString(16)}`, toBlock: `0x${head.toString(16)}` }]);
  for (const owner of new Set(events.filter((e) => e.kind === 'trade').map((e) => e.data.taker as string))) {
    if (Number((await rpc('mersennet_orders_getAccount', [owner])).collateral) > 10_000) return owner;
  }
  return undefined;
}

const python = process.env.PYTHON ?? 'python3';
// Inside the repository, so that the TypeScript examples find their packages.
const dir = mkdtempSync(join(root, '.examples-'));
let failed = 0;
const run = (b: (typeof blocks)[number], label: string, env: Record<string, string>, expect: RegExp) => {
  const file = join(dir, `example.${b.lang === 'bash' ? 'sh' : b.lang === 'ts' ? 'mts' : 'py'}`);
  // The page names a key from the keystore of cast; a test has it in the environment.
  writeFileSync(file, b.lang === 'bash' ? `set -eo pipefail\n${b.code.replace('--account bot', '--private-key "$OWNER_KEY"')}` : b.code);
  const command = b.lang === 'bash' ? 'bash' : b.lang === 'ts' ? process.execPath : python;
  const r = spawnSync(command, [file], { cwd: dir, encoding: 'utf8', timeout: 60_000, env: { PATH: process.env.PATH, HOME: process.env.HOME, NODE_NO_WARNINGS: '1', RPC_URL: rpcUrl, ...env } });
  const out = `${r.stdout}${r.stderr}`;
  const ok = r.status === 0 && expect.test(out);
  if (!ok) failed++;
  console.log(`${ok ? 'ok' : 'FAILED'}: ${b.mode} ${b.lang}, ${label}`);
  if (!ok || process.env.SHOW) console.log(out.trim().slice(0, 2_500).replace(/^/gm, '    '));
};
try {
  if (devnet) {
    for (const b of wanted) run(b, 'sends on a local node', { TRADING_KEY: process.env.TRADING_KEY!, OWNER: process.env.OWNER!, OWNER_KEY: process.env.OWNER_KEY! }, /success|status\s+1/);
  } else {
    const who = await trader();
    if (!who) console.log('no recent trader found: the accepted case was not run');
    for (const b of wanted) {
      run(b, 'an address without collateral', {}, /insufficient collateral/);
      if (who) run(b, 'a recent trader', { ME: who }, b.lang === 'bash' ? /^(?![\s\S]*refused)[\s\S]*\n0\n1\s*$/ : /would accept it/);
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
