// Open a web page in a hidden (headless) Chrome and read it over CDP.
//
// recreate-url and read-url used to need Playwright, which figma-cli does not
// install. Every Browser Mode user already has Chrome (or Edge, Brave,
// Chromium), so we start it headless with a throwaway profile. It never
// shows a window and never touches the Figma tab in the debug browser.
import { spawn } from 'child_process';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import WebSocket from 'ws';
import { detectBrowser } from '../platform.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Minimal CDP session on one page target.
function session(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl, { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 });
    let id = 0;
    const pending = new Map();
    const listeners = [];
    ws.on('message', (raw) => {
      const m = JSON.parse(raw);
      if (m.id && pending.has(m.id)) {
        const { res, rej } = pending.get(m.id);
        pending.delete(m.id);
        if (m.error) rej(new Error(m.error.message)); else res(m.result);
      } else if (m.method) listeners.forEach((l) => l(m));
    });
    ws.on('error', reject);
    ws.on('open', () => resolve({
      send: (method, params = {}) => new Promise((res, rej) => { const i = ++id; pending.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params })); }),
      on: (fn) => listeners.push(fn),
      close: () => ws.close(),
    }));
  });
}

// Run fn(page) on `url` loaded at the given viewport. page.eval(expr) returns
// the value, page.screenshot(opts) returns a Buffer.
export async function withHeadlessPage(url, { width = 1440, height = 900, settleMs = 1500, timeoutMs = 45000, bypassCSP = false } = {}, fn) {
  const browser = detectBrowser();
  if (!browser) throw new Error('No Chrome, Edge, Brave or Chromium found. Install Google Chrome.');
  // A cold Chrome on a busy machine (CI runners) sometimes needs longer than
  // usual or dies on start: give it 30 s and one more try with a new profile.
  let proc, profile, portFile;
  for (let attempt = 1; ; attempt++) {
    profile = mkdtempSync(join(tmpdir(), 'figma-cli-headless-'));
    proc = spawn(browser.path, [
      '--headless=new', '--remote-debugging-port=0', '--remote-allow-origins=*',
      `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
      '--hide-scrollbars', '--mute-audio', `--window-size=${width},${height}`, 'about:blank',
    ], { stdio: 'ignore' });
    let exited = false;
    proc.on('exit', () => { exited = true; });
    // Chrome writes the port it picked into the profile.
    portFile = join(profile, 'DevToolsActivePort');
    const start = Date.now();
    while ((!existsSync(portFile) || !readFileSync(portFile, 'utf8').includes('\n')) && !exited && Date.now() - start < 30000) await sleep(100);
    if (existsSync(portFile) && readFileSync(portFile, 'utf8').includes('\n')) break;
    proc.kill();
    try { rmSync(profile, { recursive: true, force: true }); } catch {}
    if (attempt === 2) throw new Error(`${browser.name} did not start headless`);
  }
  let s;
  try {
    const port = readFileSync(portFile, 'utf8').split('\n')[0].trim();
    const pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
    const target = pages.find((p) => p.type === 'page');
    s = await session(target.webSocketDebuggerUrl);
    await s.send('Page.enable');
    await s.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    // recreate-url draws captured pixels back into the page (data: images),
    // which a strict Content-Security-Policy would block.
    if (bypassCSP) await s.send('Page.setBypassCSP', { enabled: true });
    const loaded = new Promise((res) => s.on((m) => { if (m.method === 'Page.loadEventFired') res(); }));
    const nav = await s.send('Page.navigate', { url });
    if (nav.errorText) throw new Error(`Could not open ${url} (${nav.errorText})`);
    let loadTimer;
    await Promise.race([loaded, new Promise((r) => { loadTimer = setTimeout(r, timeoutMs); })]);
    clearTimeout(loadTimer); // a pending 45s timer kept short scripts alive
    await sleep(settleMs); // fonts, client-side rendering, entry animations
    const page = {
      width,
      height,
      send: (method, params) => s.send(method, params),
      eval: async (expression) => {
        const r = await s.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
        return r.result.value;
      },
      // The full page as JPEG pieces of at most pieceHeight px, so an agent
      // can read every part of a long page at full width. captureBeyondViewport
      // keeps the layout (100vh sections stay one screen tall).
      screenshots: async ({ pieceHeight = 4000, quality = 70 } = {}) => {
        const { cssContentSize } = await s.send('Page.getLayoutMetrics');
        const total = Math.ceil(cssContentSize?.height || height);
        const out = [];
        for (let y = 0; y < total; y += pieceHeight) {
          const { data } = await s.send('Page.captureScreenshot', { format: 'jpeg', quality, captureBeyondViewport: true,
            clip: { x: 0, y, width, height: Math.min(pieceHeight, total - y), scale: 1 } });
          out.push(Buffer.from(data, 'base64'));
        }
        return out;
      },
      screenshot: async (opts = {}) => (await page.screenshots({ pieceHeight: opts.maxHeight || 4000, quality: opts.quality }))[0],
    };
    return await fn(page);
  } finally {
    try { s?.close(); } catch {}
    proc.kill();
    await sleep(200);
    try { rmSync(profile, { recursive: true, force: true }); } catch {}
  }
}

// A compact outline of the page in reading order: the blocks (header, hero,
// sections, footer) with their background and the headings, text, buttons,
// inputs and images inside. Enough for an agent to rebuild the page with
// auto layout; the screenshot shows the look.
export const OUTLINE_JS = `(() => {
  // Any CSS color (rgb, oklch, lab, color-mix) to hex via a 1px canvas.
  const cx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  const hexCache = {};
  const hex = (c) => {
    if (!c || c === 'transparent') return null;
    if (c in hexCache) return hexCache[c];
    cx.clearRect(0, 0, 1, 1); cx.fillStyle = '#000'; cx.fillStyle = c; cx.fillRect(0, 0, 1, 1);
    const d = cx.getImageData(0, 0, 1, 1).data;
    return (hexCache[c] = d[3] < 13 ? null : '#' + [d[0], d[1], d[2]].map((x) => x.toString(16).padStart(2, '0')).join(''));
  };
  const vis = (el) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el);
    return r.width > 4 && r.height > 4 && cs.visibility !== 'hidden' && cs.display !== 'none' && +cs.opacity > 0.05; };
  const font = (cs) => cs.fontFamily.split(',')[0].replace(/["']/g, '').trim() + ' ' + cs.fontWeight + ' ' + Math.round(parseFloat(cs.fontSize)) + 'px';
  const txt = (el) => (el.innerText || '').replace(/\\s+/g, ' ').trim();
  const fonts = {}, colors = {};
  const count = (map, k) => { if (k) map[k] = (map[k] || 0) + 1; };

  // Blocks: descend through wrappers that hold a single big child.
  let root = document.body;
  for (let i = 0; i < 6; i++) {
    const kids = [...root.children].filter(vis);
    if (kids.length !== 1) break;
    root = kids[0];
  }
  // Split blocks taller than two screens into their children, so every
  // section of a long page gets its own heading in the outline.
  const big = (el) => el.getBoundingClientRect().height > innerHeight * 2;
  const kidsOf = (el) => [...el.children].filter((k) => vis(k) && k.getBoundingClientRect().height > 30);
  let blocks = kidsOf(root);
  if (!blocks.length) blocks = [root];
  for (let pass = 0; pass < 8; pass++) {
    const next = [];
    let changed = false;
    for (const b of blocks) { const k = big(b) ? kidsOf(b) : []; if (k.length) { next.push(...k); changed = true; } else next.push(b); }
    if (!changed) break;
    blocks = next;
  }
  blocks = blocks.filter((b) => getComputedStyle(b).position !== 'fixed' || b.tagName === 'HEADER' || b.tagName === 'NAV');

  const lines = [];
  const pageBg = hex(getComputedStyle(document.body).backgroundColor) || hex(getComputedStyle(document.documentElement).backgroundColor) || '#ffffff';
  lines.push('Title: ' + document.title);
  lines.push('Page: ' + document.documentElement.scrollWidth + 'x' + document.documentElement.scrollHeight + ', background ' + pageBg);

  const SEL = 'h1,h2,h3,h4,h5,h6,p,li,button,a,input,textarea,select,img,svg,label,blockquote,figcaption,td,th,span,div,article,summary,b,strong,em,small';
  for (const b of blocks.slice(0, 80)) {
    const r = b.getBoundingClientRect();
    const cs = getComputedStyle(b);
    const bg = hex(cs.backgroundColor);
    const bgImg = cs.backgroundImage && cs.backgroundImage !== 'none' ? (cs.backgroundImage.includes('gradient') ? ' gradient' : ' image') : '';
    const lay = cs.display.includes('flex') ? ' flex-' + (cs.flexDirection.startsWith('row') ? 'row' : 'col') : cs.display.includes('grid') ? ' grid ' + cs.gridTemplateColumns.split(' ').length + ' cols' : '';
    const name = b.tagName.toLowerCase() + (b.id ? '#' + b.id : '') + (typeof b.className === 'string' && b.className ? '.' + b.className.trim().split(/\\s+/)[0].slice(0, 24) : '');
    lines.push('');
    lines.push('## ' + name + ' y=' + Math.round(r.top + scrollY) + ' h=' + Math.round(r.height) + (bg ? ' bg ' + bg : '') + bgImg + lay);
    let n = 0;
    const seen = new Set();
    for (const el of b.querySelectorAll(SEL)) {
      if (n >= 150) { lines.push('  …'); break; }
      if (!vis(el)) continue;
      if ([...seen].some((s) => s.contains(el))) continue;
      const t = el.tagName.toLowerCase();
      const ecs = getComputedStyle(el);
      const er = el.getBoundingClientRect();
      const pos = ' @' + Math.round(er.left) + ',' + Math.round(er.top + scrollY) + ' ' + Math.round(er.width) + 'x' + Math.round(er.height);
      const isBtn = t === 'button' || el.getAttribute('role') === 'button' || (t === 'a' && (hex(ecs.backgroundColor) || parseFloat(ecs.borderWidth) > 0) && er.height < 80);
      let line = null;
      if (/^h[1-6]$/.test(t)) { line = t.toUpperCase() + ' "' + txt(el).slice(0, 160) + '" ' + font(ecs) + ' ' + hex(ecs.color); count(fonts, font(ecs)); }
      else if (isBtn && txt(el)) { line = 'BUTTON "' + txt(el).slice(0, 60) + '" bg ' + (hex(ecs.backgroundColor) || 'none') + ' text ' + hex(ecs.color) + ' radius ' + Math.round(parseFloat(ecs.borderRadius) || 0) + (parseFloat(ecs.borderWidth) > 0 ? ' border ' + hex(ecs.borderColor) : '') + ' ' + font(ecs); count(colors, hex(ecs.backgroundColor)); }
      else if (t === 'input' || t === 'textarea' || t === 'select') line = 'INPUT "' + (el.placeholder || el.value || '').slice(0, 60) + '"';
      else if (t === 'img') { if (er.width >= 24) line = 'IMAGE "' + (el.alt || '').slice(0, 60) + '"'; }
      else if (t === 'svg') { if (er.width >= 40) line = 'GRAPHIC svg'; else continue; }
      else if (t === 'a' && txt(el) && txt(el).length < 40) line = 'LINK "' + txt(el) + '" ' + hex(ecs.color);
      else if (['p', 'li', 'blockquote', 'figcaption', 'label', 'td', 'th'].includes(t) && txt(el)) { line = t.toUpperCase() + ' "' + txt(el).slice(0, 140) + '" ' + font(ecs) + ' ' + hex(ecs.color); count(fonts, font(ecs)); }
      // text that sits next to child elements too ("$49" before "<span>/ month</span>")
      else if (['span', 'div', 'summary', 'b', 'strong', 'em', 'small'].includes(t) && txt(el) && txt(el).length > 1 && (el.children.length === 0 || [...el.childNodes].some((c) => c.nodeType === 3 && c.textContent.trim()) || [...el.children].every((c) => getComputedStyle(c).display.startsWith('inline')))) { line = 'TEXT "' + txt(el).slice(0, 160) + '" ' + font(ecs) + ' ' + hex(ecs.color); count(fonts, font(ecs)); }
      // cards and panels: their fill, border, radius and shadow (contents follow)
      else if (el !== b && ['div', 'li', 'article', 'a'].includes(t) && er.width >= 60 && er.height >= 30) {
        const bgc = hex(ecs.backgroundColor), bw = parseFloat(ecs.borderTopWidth) || 0, sh = ecs.boxShadow && ecs.boxShadow !== 'none';
        const grad = ecs.backgroundImage && ecs.backgroundImage !== 'none';
        if (bgc || bw > 0 || sh || grad) {
          lines.push('  BOX' + (bgc ? ' bg ' + bgc : '') + (grad ? (ecs.backgroundImage.includes('gradient') ? ' gradient' : ' image') : '') + (bw > 0 ? ' border ' + bw + 'px ' + hex(ecs.borderTopColor) : '') + ' radius ' + Math.round(parseFloat(ecs.borderTopLeftRadius) || 0) + (sh ? ' shadow' : '') + pos);
          n++;
        }
        continue;
      }
      if (!line) continue;
      seen.add(el);
      lines.push('  ' + line + pos);
      n++;
    }
  }
  const top = (m) => Object.entries(m).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k]) => k).join(', ');
  // The summary always survives; a very long page loses its last blocks.
  const tail = '\\n\\nFonts used most: ' + top(fonts) + '\\nButton colors: ' + top(colors);
  let body = lines.join('\\n');
  if (body.length > 60000) body = body.slice(0, 60000).replace(/\\n[^\\n]*$/, '') + '\\n… (page continues, see the screenshot)';
  return body + tail;
})()`;
