/** The facts page is up to date, its examples run, and the bot's dry run works. Reads only. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const run = (args: string[], env: Record<string, string> = {}) => {
  const r = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', timeout: 100_000, env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env } });
  return { code: r.status, out: r.stdout + r.stderr };
};

test('AGENTS.md says what the live network says', () => {
  const r = run(['scripts/build-agents-md.ts', '--check']);
  assert.equal(r.code, 0, r.out);
});

test('every read-only example of AGENTS.md runs', () => {
  const r = run(['scripts/run-agents-md.ts']);
  assert.equal(r.code, 0, r.out);
  assert.equal(r.out.match(/^ok: read/gm)?.length, 6, r.out);
});

test('the example bot refuses an address without collateral and sends nothing', () => {
  const r = run(['examples/bot/bot.ts'], { ACCOUNT: '0x000000000000000000000000000000000000dEaD' });
  assert.equal(r.code, 1);
  assert.match(r.out, /insufficient collateral/);
});
