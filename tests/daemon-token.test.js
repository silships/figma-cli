// The CLI writes a new token whenever it takes the daemon for dead. The daemon
// that still holds the port has to accept it, or every command fails with 403.
import { it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

let daemon, home, port;
const tokenFile = () => join(home, '.figma-ds-cli', `.daemon-token-${port}`);
const health = async (token) => (await fetch(`http://127.0.0.1:${port}/health`, { headers: { 'X-Daemon-Token': token } })).status;

before(async () => {
  port = await new Promise((res) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
  home = mkdtempSync(join(tmpdir(), 'figma-cli-token-'));
  mkdirSync(join(home, '.figma-ds-cli'), { recursive: true });
  writeFileSync(tokenFile(), 'first');
  daemon = spawn(process.execPath, [fileURLToPath(new URL('../src/daemon.js', import.meta.url))], {
    env: { ...process.env, HOME: home, USERPROFILE: home, DAEMON_PORT: String(port), DAEMON_MODE: 'plugin' }, stdio: 'ignore',
  });
  for (let i = 0; i < 50; i++) { try { await health('first'); return; } catch { await new Promise((r) => setTimeout(r, 100)); } }
  throw new Error('daemon did not start');
});
after(() => { daemon.kill(); rmSync(home, { recursive: true, force: true }); });

it('accepts a rotated token and nothing else', async () => {
  assert.equal(await health('first'), 200);
  assert.equal(await health('wrong'), 403);
  writeFileSync(tokenFile(), 'second');
  assert.equal(await health('second'), 200);
  assert.equal(await health('first'), 403);
  rmSync(tokenFile());
  assert.equal(await health('undefined'), 403);
});
