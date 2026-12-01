// Rebuild a web page in Figma (shared by recreate-url, styleguide and
// dark-mode): snapshot in a hidden Chrome, match fonts, build in batches.
import { daemonExec, fastEval } from './cli-core.js';
import { classifyDaemonError } from './timeouts.js';
import { withHeadlessPage } from './headless-page.js';
import { snapshotUrl, finalizeTree, planBatches, builderCode, resolveFont, cssFamilies, familyCandidates, countNodes } from './web-to-figma.js';

export async function evalBig(code) {
  try {
    return await daemonExec('eval', { code, timeoutMs: 170000 }, 180000);
  } catch (e) {
    if (classifyDaemonError(e) !== 'connection') throw e;
    return await fastEval(code);
  }
}

export const normalizeUrl = (url) => (/^[a-z]+:\/\//i.test(url) ? url : (/^(localhost|127\.|\d+\.\d+\.\d+\.\d+)/.test(url) ? 'http://' : 'https://') + url);

const walkTree = (node, fn) => { fn(node); for (const c of node.children || []) walkTree(c, fn); };

// → { rootId, root, stats, substituted[], errors[], errorCount, themeApplied }
export async function recreatePage(url, { width = 1440, height = 900, name, maxNodes = 15000, theme, place, onProgress = () => {} } = {}) {
  url = normalizeUrl(url);
  const shot = await withHeadlessPage(url, { width, height, settleMs: 2500, bypassCSP: true },
    (page) => snapshotUrl(page, { maxNodes, theme, onProgress }));
  return buildPage(shot, url, { name, theme, place, onProgress });
}

// Build a snapshot (from snapshotUrl) in Figma.
export async function buildPage({ snap, images, themeApplied }, url, { name, theme, place, onProgress = () => {} } = {}) {
  const root = snap.root;
  if (name) root.name = name;
  else if (theme === 'dark' && themeApplied) root.name += ' · Dark';

  onProgress('Matching fonts');
  const wanted = new Set(['inter', 'sf pro', 'sf pro text', 'segoe ui', 'roboto']);
  walkTree(root, (n) => { if (n.k === 'text') for (const s of n.segs) for (const f of cssFamilies(s.st.fam)) for (const c of familyCandidates(f)) wanted.add(c.toLowerCase()); });
  const available = await evalBig(`const want = new Set(${JSON.stringify([...wanted])});
const out = {};
for (const f of await figma.listAvailableFontsAsync()) {
  const k = f.fontName.family.toLowerCase();
  if (!want.has(k)) continue;
  (out[k] ||= { family: f.fontName.family, styles: [] }).styles.push(f.fontName.style);
}
return out;`) || {};
  const cache = new Map(), substituted = new Set();
  const fontFor = (st) => {
    const key = st.fam + '|' + st.wt + '|' + st.it;
    if (!cache.has(key)) {
      const f = resolveFont(st.fam, st.wt, st.it, available);
      if (f.substituted) substituted.add(f.substituted);
      cache.set(key, f);
    }
    return cache.get(key);
  };
  finalizeTree(root, images, fontFor);
  const fontsOf = (nodes) => {
    const set = new Map();
    for (const n of nodes) walkTree(n, (x) => { if (x.k === 'text') for (const r of x.ranges) set.set(r.font.family + '|' + r.font.style, r.font); });
    return [...set.values()];
  };

  onProgress('Building in Figma');
  const errors = [];
  let errorCount = 0, built = 0;
  const total = countNodes(root);
  const run = async (data) => {
    const res = await evalBig(builderCode(data));
    if (res && res.errors) { errors.push(...res.errors); errorCount += res.errorCount || 0; }
    return res || { made: [] };
  };
  const sendChildren = async (parentId, frame) => {
    for (const b of planBatches(frame.children)) {
      const res = await run({ parentId, px: frame.x, py: frame.y, fonts: fontsOf(b.nodes), nodes: b.nodes });
      for (const n of b.nodes) walkTree(n, () => built++);
      onProgress(`Building in Figma ${Math.min(built, total)}/${total} layers`);
      if (b.shellOf && res.made[0]) await sendChildren(res.made[0], b.shellOf);
    }
  };
  const top = await run({ parentId: null, place, source: { url, theme: themeApplied ? 'dark' : 'light' }, fonts: [], nodes: [{ ...root, children: [] }] });
  const rootId = top.made[0];
  if (!rootId) throw new Error('Figma did not create the page frame' + (errors[0] ? ': ' + errors[0] : ''));
  await sendChildren(rootId, root);
  return { rootId, root, stats: snap.stats, substituted: [...substituted], errors, errorCount, themeApplied };
}
