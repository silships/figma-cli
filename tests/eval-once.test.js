// Code that may have reached Figma runs once. A second run duplicates whatever
// the first one built (#47), so these tests drive the real daemon with a fake
// FigCli window and count how often the code arrives.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { classifyDaemonError, mayRetryEval } from '../src/lib/timeouts.js';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// figma-cli only accepts these ports. Take the last free one, away from a session in use.
const isFree = (port) => new Promise((res) => { const s = createServer(); s.on('error', () => res(false)); s.listen(port, () => s.close(() => res(true))); });
const freePort = async () => { for (const p of [3460, 3459, 3458, 3457]) if (await isFree(p)) return p; return null; };

describe('retry policy', () => {
  it('retries only when nothing can have run', () => {
    assert.equal(mayRetryEval(new Error('Plugin not connected. Start the plugin.')), true);
    assert.equal(mayRetryEval(new Error('Not connected to Figma')), true);
    assert.equal(mayRetryEval(new Error('Execution timeout (30s)')), false);
    assert.equal(mayRetryEval(new Error('Plugin disconnected before it answered')), false);
  });

  it('a connection that broke after sending is not "nothing ran"', () => {
    const broke = (code) => Object.assign(new TypeError('fetch failed'), { cause: { code } });
    assert.equal(classifyDaemonError(broke('ECONNREFUSED')), 'connection');
    assert.equal(classifyDaemonError(broke('ECONNRESET')), 'interrupted');
    assert.equal(classifyDaemonError(broke('UND_ERR_SOCKET')), 'interrupted');
    assert.equal(classifyDaemonError(new Error('Plugin disconnected before it answered')), 'interrupted');
  });
});

describe('Safe Mode runs eval once', () => {
  let daemon, port, home, ws, received, reply;

  const connect = () => new Promise((resolve, reject) => {
    ws = new WebSocket(`ws://127.0.0.1:${port}/plugin`);
    ws.on('error', reject);
    ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', version: 'test', instance: 'w1', file: 'Test' })));
    ws.on('message', (raw) => {
      const m = JSON.parse(raw);
      if (m.type === 'welcome') resolve();
      if (m.type === 'busy') reject(new Error('another FigCli window took the test daemon'));
      if (m.action === 'eval') { received.push(m); reply(m); }
    });
  });
  const cli = (...args) => new Promise((resolve) => {
    const p = spawn(process.execPath, [join(SRC, 'index.js'), ...args], { env: { ...process.env, HOME: home, USERPROFILE: home, DAEMON_PORT: String(port), FIGMA_FILE: '' } });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    p.on('close', (code) => resolve({ code, out }));
  });
  const runsOf = (marker) => received.filter((m) => m.code.includes(marker)).length;

  before(async () => {
    port = await freePort();
    if (!port) throw new Error('ports 3457 to 3460 are all in use');
    home = mkdtempSync(join(tmpdir(), 'figma-cli-once-'));
    mkdirSync(join(home, '.figma-ds-cli'), { recursive: true });
    writeFileSync(join(home, '.figma-ds-cli', `.daemon-token-${port}`), 'test-token');
    received = [];
    reply = (m) => ws.send(JSON.stringify({ type: 'result', id: m.id, result: 'ok' }));
    daemon = spawn(process.execPath, [join(SRC, 'daemon.js')], {
      env: { ...process.env, HOME: home, USERPROFILE: home, DAEMON_PORT: String(port), DAEMON_MODE: 'plugin', FIGMA_FILE: '' }, stdio: 'ignore',
    });
    for (let i = 0; i < 50; i++) { try { await connect(); return; } catch { await sleep(100); } }
    throw new Error('daemon did not start');
  });
  after(() => { try { ws.close(); } catch {} daemon.kill(); });

  it('answers normally and exits 0', async () => {
    const r = await cli('eval', '"MARK_OK"');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /ok/);
  });

  it('a failing script runs once and exits 1', async () => {
    reply = (m) => ws.send(JSON.stringify(m.code.includes('MARK_FAIL') ? { type: 'result', id: m.id, error: 'boom' } : { type: 'result', id: m.id, result: 'ok' }));
    const r = await cli('eval', '"MARK_FAIL"');
    assert.equal(runsOf('MARK_FAIL'), 1, r.out || 'no output');
    assert.equal(r.code, 1, r.out || "no output");
    assert.match(r.out, /boom/);
  });

  it('a failing file run exits 1 too', async () => {
    const f = join(home, 'x.js');
    writeFileSync(f, '"MARK_FAIL_FILE"');
    reply = (m) => ws.send(JSON.stringify(m.code.includes('MARK_FAIL') ? { type: 'result', id: m.id, error: 'boom' } : { type: 'result', id: m.id, result: 'ok' }));
    const r = await cli('run', f);
    assert.equal(runsOf('MARK_FAIL_FILE'), 1, r.out || 'no output');
    assert.equal(r.code, 1, r.out || "no output");
  });

  it('a window that closes mid-run does not get the code again after it reconnects', async () => {
    reply = (m) => {
      if (m.code.includes('MARK_DROP') && runsOf('MARK_DROP') === 1) { ws.close(); setTimeout(() => connect().catch(() => {}), 100); }
      else ws.send(JSON.stringify({ type: 'result', id: m.id, result: 'ok' }));
    };
    const r = await cli('eval', '"MARK_DROP"');
    assert.equal(runsOf('MARK_DROP'), 1, r.out || 'no output');
    assert.equal(r.code, 1, r.out || "no output");
    assert.match(r.out, /may have run/);
  });

  it('sends a deadline so the plugin can drop work nobody waits for', () => {
    assert.ok(received.length > 0);
    assert.ok(received.every((m) => m.deadline > Date.now() - 60000));
  });
});

describe('FigCli drops expired work', () => {
  it('does not run code whose deadline passed while it was queued', async () => {
    const { readFileSync } = await import('node:fs');
    const posted = [];
    const figma = {
      root: { name: 'T' }, showUI() {}, on() {}, notify() {},
      ui: { postMessage: (m) => posted.push(m) },
    };
    const code = readFileSync(fileURLToPath(new URL('../plugin/code.js', import.meta.url)), 'utf8');
    globalThis.__ran = 0;
    // unref: the 25 s timeout of a finished command must not keep the test alive
    new Function('figma', '__html__', 'setTimeout', code)(figma, '', (fn, ms) => setTimeout(fn, ms).unref());
    await figma.ui.onmessage({ type: 'eval', id: 1, code: 'globalThis.__ran++', deadline: Date.now() - 1 });
    assert.equal(globalThis.__ran, 0);
    assert.match(posted.at(-1).error, /not run/);
    await figma.ui.onmessage({ type: 'eval', id: 2, code: 'globalThis.__ran++', deadline: Date.now() + 5000 });
    await figma.ui.onmessage({ type: 'eval', id: 3, code: 'globalThis.__ran++' });
    assert.equal(globalThis.__ran, 2);
    delete globalThis.__ran;
  });

  it('the plugin window passes the deadline on', async () => {
    const { readFileSync } = await import('node:fs');
    assert.match(readFileSync(fileURLToPath(new URL('../plugin/ui.html', import.meta.url)), 'utf8'), /type: 'eval',[^}]*deadline: msg\.deadline/);
  });
});

it('reaches the daemon by the address it listens on, not by the name localhost', async () => {
  const { readFileSync, readdirSync } = await import('node:fs');
  // The daemon binds 127.0.0.1 only. Where localhost means ::1 first, fetch fails.
  for (const f of readdirSync(SRC, { recursive: true }).filter((n) => n.endsWith('.js'))) {
    assert.doesNotMatch(readFileSync(join(SRC, f), 'utf8'), /http:\/\/localhost:\$\{/, f);
  }
});
