// A PNG over ~290 KB made `export node` fail with "fetch failed" (#76): sent as
// a JSON number array it outgrew the 1 MiB execSync keeps by default. These
// tests drive the real daemon with a fake FigCli window that runs the export
// code against a fake figma, and compare the written file byte for byte.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Lowest free port first: eval-once.test.js runs in parallel and starts at 3460.
const isFree = (port) => new Promise((res) => { const s = createServer(); s.on('error', () => res(false)); s.listen(port, '127.0.0.1', () => s.close(() => res(true))); });
const freePort = async () => { for (const p of [3457, 3458, 3459, 3460]) if (await isFree(p)) return p; return null; };

// 900 KB is over the limit even as base64, so it needs maxBuffer too.
const PNG = Uint8Array.from({ length: 900_000 }, (_, i) => (i * 31) % 256);
const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><title>é</title></svg>');

describe('exports larger than the default execSync buffer', () => {
  let daemon, port, home, ws, replySize;

  const node = { id: '1:2', name: 'Card', width: 1200, height: 630, exportAsync: async ({ format }) => (format === 'SVG' ? SVG : PNG) };
  const figma = {
    currentPage: { selection: [node] },
    getNodeByIdAsync: async (id) => (id === node.id ? node : null),
    base64Encode: (bytes) => Buffer.from(bytes).toString('base64'),
  };

  const connect = () => new Promise((resolve, reject) => {
    ws = new WebSocket(`ws://127.0.0.1:${port}/plugin`);
    ws.on('error', reject);
    ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', version: 'test', instance: 'w1', file: 'Test' })));
    ws.on('message', async (raw) => {
      const m = JSON.parse(raw);
      if (m.type === 'welcome') resolve();
      if (m.type === 'busy') reject(new Error('another FigCli window took the test daemon'));
      if (m.action === 'eval') {
        const result = await new Function('figma', `return ${m.code}`)(figma);
        const reply = JSON.stringify({ type: 'result', id: m.id, result });
        replySize = reply.length;
        ws.send(reply);
      }
    });
  });
  // FIGMA_PORT 9: a failing export must not fall through to a real Figma.
  const cli = (...args) => new Promise((resolve) => {
    const p = spawn(process.execPath, [join(SRC, 'index.js'), ...args], { env: { ...process.env, HOME: home, USERPROFILE: home, DAEMON_PORT: String(port), FIGMA_PORT: '9', FIGMA_FILE: '' } });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    p.on('close', (code) => resolve({ code, out }));
  });

  before(async () => {
    port = await freePort();
    if (!port) throw new Error('ports 3457 to 3460 are all in use');
    home = mkdtempSync(join(tmpdir(), 'figma-cli-export-'));
    mkdirSync(join(home, '.figma-ds-cli'), { recursive: true });
    writeFileSync(join(home, '.figma-ds-cli', `.daemon-token-${port}`), 'test-token');
    daemon = spawn(process.execPath, [join(SRC, 'daemon.js')], {
      env: { ...process.env, HOME: home, USERPROFILE: home, DAEMON_PORT: String(port), DAEMON_MODE: 'plugin', FIGMA_FILE: '' }, stdio: 'ignore',
    });
    for (let i = 0; i < 50; i++) { try { await connect(); return; } catch { await sleep(100); } }
    throw new Error('daemon did not start');
  });
  after(() => { try { ws.close(); } catch {} daemon.kill(); });

  for (const [name, args] of [['export node', ['export', 'node', '1:2']], ['export screenshot', ['export', 'screenshot']]]) {
    it(`${name} writes a large PNG unchanged`, async () => {
      const file = join(home, 'large.png');
      writeFileSync(file, '');
      const r = await cli(...args, '-o', file);
      assert.equal(r.code, 0, r.out);
      assert.ok(readFileSync(file).equals(Buffer.from(PNG)), 'the file differs from the exported bytes');
      assert.ok(replySize < PNG.length * 1.5, `reply of ${replySize} bytes for a ${PNG.length} byte PNG`);
    });

    it(`${name} still writes an SVG unchanged`, async () => {
      const file = join(home, 'icon.svg');
      writeFileSync(file, '');
      const r = await cli(...args, '-f', 'svg', '-o', file);
      assert.equal(r.code, 0, r.out);
      assert.ok(readFileSync(file).equals(Buffer.from(SVG)), 'the file differs from the exported bytes');
    });
  }
});
