import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checksum } from '../../src/abi.ts';
import { addressOf } from '../../src/tx.ts';
import { tempDir } from './mock.ts';

const cli = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));

test('--new-key writes a private file once and prints only the address', () => {
  const file = join(tempDir(), 'agent.key');
  const address = execFileSync(process.execPath, [cli, '--new-key', file], { encoding: 'utf8' }).trim();
  const key = readFileSync(file, 'utf8').trim();
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.equal(address, checksum(addressOf(Buffer.from(key, 'hex'))));
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  const again = spawnSync(process.execPath, [cli, '--new-key', file], { encoding: 'utf8' });
  assert.equal(again.status, 2);
  assert.match(again.stderr, /exists already/);
  assert.equal(readFileSync(file, 'utf8').trim(), key, 'an existing key is never overwritten');
});

test('unknown options stop the program', () => {
  assert.equal(spawnSync(process.execPath, [cli, '--sign-everything'], { encoding: 'utf8' }).status, 2);
});
