// Commands: open <name>, new [name] — open a Figma file by name, or create one.
//
// Both drive the debug browser over CDP (Browser Mode) and use Figma's own
// web endpoints with the logged-in session: /api/recent_files and the file
// search for `open`, /design/new plus a rename for `new`. No daemon needed.
// Files open from the Figma home page inside the web app, because a direct
// file URL makes figma.com hand the file to the desktop app.
// The desktop app cannot open tabs over CDP. It gets figma:// links instead.
import chalk from 'chalk';
import { program } from '../lib/cli-core.js';
import { getCdpPort } from '../figma-patch.js';
import { evalInTab, FIGMA_HOME, TAB_STATE_JS, routeJs, isLoginUrl } from '../lib/browser-mode.js';
import { rankFiles, fileUrl, desktopUrl, findFilesCode, renameFileCode } from '../lib/file-nav.js';
import { cdpOwner } from '../lib/connect-plan.js';
import { openFigmaLink } from '../platform.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const keyOf = (url) => (String(url || '').match(/figma\.com\/(?:design|file|board|slides|site|make|buzz)\/([A-Za-z0-9]{10,})/) || [])[1] || null;

async function cdp(path, method = 'GET') {
  const res = await fetch(`http://127.0.0.1:${getCdpPort()}${path}`, { method, signal: AbortSignal.timeout(3000) });
  return res.json();
}
const tabs = async () => (await cdp('/json')).filter((p) => p.type === 'page');

function fail(msg) { console.error(chalk.red('✗ ' + msg)); process.exit(1); }

async function browserTabs() {
  try { return await tabs(); } catch {
    fail('No debug browser on port ' + getCdpPort() + '. Run "figma-cli connect" first (Browser Mode).');
  }
}

const isDesktop = async () => cdpOwner(await cdp('/json/version').catch(() => null)) === 'desktop';

async function isLoaded(tab) {
  const st = await evalInTab(tab.webSocketDebuggerUrl, TAB_STATE_JS);
  return typeof st === 'string' && st.startsWith('loaded:');
}

// Open a figma:// link in the desktop app and wait for the tab that test()
// accepts. Returns the loaded tab or null.
async function openInDesktop(url, test, waitMs = 40000) {
  openFigmaLink(url);
  const start = Date.now();
  while (Date.now() - start < waitMs) {
    const t = (await tabs().catch(() => [])).find(test);
    if (t && await isLoaded(t)) return t;
    await sleep(400);
  }
  return null;
}

// Wait until tab `id` satisfies test(tab). Returns the tab or null.
async function waitTab(id, test, waitMs) {
  const start = Date.now();
  while (Date.now() - start < waitMs) {
    const t = (await tabs().catch(() => [])).find((p) => p.id === id);
    if (t && await test(t)) return t;
    await sleep(400);
  }
  return null;
}

// A new tab with the Figma file browser, ready to route inside the web app.
async function openHomeTab() {
  const t = await cdp(`/json/new?${encodeURIComponent(FIGMA_HOME)}`, 'PUT');
  const ready = await waitTab(t.id, async (p) => / [–-] Figma$/.test(p.title) && !isLoginUrl(p.url), 20000);
  if (!ready) fail('Figma did not load in the browser (signed out?).');
  return ready;
}

// Route the tab to a path inside the web app and wait for the editor canvas.
// TAB_STATE_JS also clicks "Open here instead" when the desktop app grabs it.
async function routeAndLoad(tab, path, { waitKey = true } = {}) {
  await evalInTab(tab.webSocketDebuggerUrl, routeJs(path));
  const loaded = await waitTab(tab.id, async (p) => {
    if (waitKey && !keyOf(p.url)) return false;
    const st = await evalInTab(p.webSocketDebuggerUrl, TAB_STATE_JS);
    return typeof st === 'string' && st.startsWith('loaded:');
  }, 40000);
  if (!loaded) fail('The file did not finish loading in the browser.');
  return loaded;
}

// Any signed-in figma.com tab can run the page-context requests.
async function figmaTab(pages) {
  return pages.find((p) => /figma\.com\//.test(p.url) && !isLoginUrl(p.url)) || openHomeTab();
}

const parse = (v) => { try { return JSON.parse(v); } catch { return null; } };

// Rename on the server, then reload the tab: the open editor never picks up
// a server-side rename and keeps showing the old name (tab title, file menu,
// figma.root.name). Returns 'ok' or the error.
async function renameAndReload(tab, key, name) {
  const r = await evalInTab(tab.webSocketDebuggerUrl, renameFileCode(key, name), 10000, { awaitPromise: true });
  if (r !== 'ok') return r || 'no answer';
  await evalInTab(tab.webSocketDebuggerUrl, 'location.reload()');
  await sleep(500);
  const title = name + ' – Figma';
  const loaded = await waitTab(tab.id, async (p) => {
    if (p.title !== title) return false;
    const st = await evalInTab(p.webSocketDebuggerUrl, TAB_STATE_JS);
    return typeof st === 'string' && st.startsWith('loaded:');
  }, 40000);
  return loaded ? 'ok' : 'renamed, but the tab did not reload';
}

program
  .command('open <name>')
  .description('Open a Figma file by name (recent files and Figma\'s file search) in the debug browser')
  .option('--json', 'print the result as JSON')
  .action(async (name, options) => {
    const pages = await browserTabs();
    const runner = await figmaTab(pages);
    const files = parse(await evalInTab(runner.webSocketDebuggerUrl, findFilesCode(name), 15000, { awaitPromise: true }));
    if (!Array.isArray(files)) fail('Figma\'s file search did not answer.');
    const hits = rankFiles(files, name);
    if (!hits.length) {
      const recent = files.filter((f) => f.source === 'recent').slice(0, 5).map((f) => f.name);
      fail(`No file matches "${name}".` + (recent.length ? ` Recent files: ${recent.join(', ')}` : ''));
    }
    const f = hits[0];
    const out = (state) => {
      if (options.json) console.log(JSON.stringify({ ok: true, state, key: f.key, name: f.name, url: fileUrl(f) }));
      else console.log(chalk.green(`✓ ${state} "${f.name}" (${f.key})`));
      process.exit(0);
    };
    const open = (await tabs()).find((p) => keyOf(p.url) === f.key);
    if (await isDesktop()) {
      // The link also brings a file that is already open to the front.
      if (!await openInDesktop(desktopUrl(f), (p) => keyOf(p.url) === f.key)) fail('The file did not finish loading in the Figma app.');
      return out(open ? 'switched to' : 'opened');
    }
    if (open) { await cdp(`/json/activate/${open.id}`).catch(() => {}); return out('switched to'); }
    const home = await openHomeTab();
    await routeAndLoad(home, new URL(fileUrl(f)).pathname);
    await cdp(`/json/activate/${home.id}`).catch(() => {});
    out('opened');
  });

program
  .command('new [name]')
  .description('Create a new Figma design file in your drafts and open it in the debug browser')
  .option('--json', 'print the result as JSON')
  .action(async (name, options) => {
    const before = new Set((await browserTabs()).map((p) => keyOf(p.url)));
    let tab;
    if (await isDesktop()) {
      tab = await openInDesktop('figma://file/new', (p) => keyOf(p.url) && !before.has(keyOf(p.url)));
    } else {
      // Routing to /design/new inside the web app never creates the file:
      // only a real page load of that URL does.
      const t = await cdp(`/json/new?${encodeURIComponent('https://www.figma.com/design/new')}`, 'PUT');
      tab = await waitTab(t.id, async (p) => keyOf(p.url) && isLoaded(p), 40000);
    }
    if (!tab) fail('Figma did not create the file (signed out?).');
    const key = keyOf(tab.url);
    let finalName = 'Untitled';
    if (name && name.trim()) {
      const r = await renameAndReload(tab, key, name.trim());
      if (r === 'ok') finalName = name.trim();
      else console.error(chalk.yellow(`⚠ created, but the rename failed (${r})`));
    }
    await cdp(`/json/activate/${tab.id}`).catch(() => {});
    if (options.json) console.log(JSON.stringify({ ok: true, key, name: finalName, url: `https://www.figma.com/design/${key}` }));
    else console.log(chalk.green(`✓ created "${finalName}" (${key}) in your drafts`));
    process.exit(0);
  });

program
  .command('rename-file <name>')
  .description('Rename an open Figma file (Browser Mode). Default: the file pinned with FIGMA_FILE, else the only open one')
  .option('--key <key>', 'file key of the open file to rename')
  .option('--json', 'print the result as JSON')
  .action(async (name, options) => {
    const pages = (await browserTabs()).filter((p) => keyOf(p.url));
    const pin = options.key || process.env.FIGMA_FILE || '';
    let hits = pin
      ? pages.filter((p) => keyOf(p.url) === pin || p.title.toLowerCase().includes(pin.toLowerCase()))
      : pages;
    const exact = hits.filter((p) => keyOf(p.url) === pin);
    if (exact.length) hits = exact.slice(0, 1);
    if (!hits.length) fail(pin ? `No open file matches "${pin}".` : 'No Figma file is open in the browser.');
    if (hits.length > 1) fail('Several files are open. Pin one: FIGMA_FILE="<name>" figma-cli rename-file "' + name + '"');
    const tab = hits[0];
    const key = keyOf(tab.url);
    const r = await renameAndReload(tab, key, name.trim());
    if (r !== 'ok') {
      if (options.json) { console.log(JSON.stringify({ ok: false, error: r })); process.exit(1); }
      fail(r);
    }
    if (options.json) console.log(JSON.stringify({ ok: true, key, name: name.trim() }));
    else console.log(chalk.green(`✓ renamed to "${name.trim()}" (${key})`));
    process.exit(0);
  });
