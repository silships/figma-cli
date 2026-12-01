// recreate-url: turn a dom-snapshot tree into Figma nodes.
//
//   1. snapshotPage() in a headless Chrome gives the box/text/svg tree
//   2. captureRasters() takes pixels for what Figma cannot draw natively
//   3. resolveFonts() maps CSS font stacks onto fonts Figma has
//   4. planBatches() cuts the tree into evals of a few MB each
//   5. BUILDER_JS creates the nodes inside Figma
//
// Pure helpers are exported for the unit tests.
import { SNAPSHOT_JS, PREPARE_JS, ISOLATE_CSS, PAIR_JS, PAIR_LIGHT_JS, DARK_THEME_JS } from './dom-snapshot.js';

const MAX_IMG = 4096; // Figma downsizes images above this on either side

// ---------- gradients ----------

// CSS angle (0 = to top, clockwise) or corner keyword → angle in radians
export function cornerAngle(corner, w, h) {
  const has = (k) => corner.includes(k);
  const dx = has('right') ? 1 : -1, dy = has('bottom') ? 1 : -1;
  // direction perpendicular to the diagonal between the two neighbouring corners
  return Math.atan2(dx * h, -dy * w);
}

// Figma gradientTransform for a CSS linear gradient on a w×h box, plus the
// stop positions normalised onto that gradient line.
export function linearGradientPaint(g, w, h) {
  w = Math.max(w, 0.01); h = Math.max(h, 0.01);
  const a = g.corner ? cornerAngle(g.corner, w, h) : g.angle;
  const dir = { x: Math.sin(a), y: -Math.cos(a) };
  const L = Math.abs(w * Math.sin(a)) + Math.abs(h * Math.cos(a)) || 1;
  const p0 = { x: (w / 2 - dir.x * L / 2) / w, y: (h / 2 - dir.y * L / 2) / h };
  const d = { x: dir.x * L / w, y: dir.y * L / h };
  const n = { x: -dir.y * L / w, y: dir.x * L / h };
  // A maps gradient space (u along the line, v across) to node space;
  // Figma wants the inverse.
  const A = [[d.x, n.x, p0.x - 0.5 * n.x], [d.y, n.y, p0.y - 0.5 * n.y]];
  const det = A[0][0] * A[1][1] - A[0][1] * A[1][0] || 1e-9;
  const inv = [
    [A[1][1] / det, -A[0][1] / det, (A[0][1] * A[1][2] - A[1][1] * A[0][2]) / det],
    [-A[1][0] / det, A[0][0] / det, (A[1][0] * A[0][2] - A[0][0] * A[1][2]) / det],
  ];
  // stop positions: px → fraction, missing ones spread evenly
  const pos = g.stops.map((s) => (s.p ? (s.p.pct !== undefined ? s.p.pct : s.p.px / L) : null));
  if (pos[0] === null) pos[0] = 0;
  if (pos[pos.length - 1] === null) pos[pos.length - 1] = 1;
  for (let i = 1; i < pos.length; i++) {
    if (pos[i] !== null) { pos[i] = Math.max(pos[i], pos[i - 1]); continue; }
    let j = i; while (pos[j] === null) j++;
    for (let k = i; k < j; k++) pos[k] = pos[i - 1] + (pos[j] - pos[i - 1]) * (k - i + 1) / (j - i + 1);
    i = j - 1;
  }
  return {
    type: 'GRADIENT_LINEAR',
    gradientTransform: inv,
    gradientStops: g.stops.map((s, i) => ({ position: Math.min(1, Math.max(0, pos[i])), color: { r: s.c.r, g: s.c.g, b: s.c.b, a: s.c.a } })),
  };
}

const solid = (c) => ({ type: 'SOLID', color: { r: c.r, g: c.g, b: c.b }, opacity: c.a === undefined ? 1 : c.a });

// ---------- fonts ----------

const GENERIC = /^(serif|sans-serif|monospace|cursive|fantasy|system-ui|ui-sans-serif|ui-serif|ui-monospace|ui-rounded|-apple-system|blinkmacsystemfont|emoji|math|fangsong|apple color emoji|segoe ui emoji|segoe ui symbol|noto color emoji)$/i;

// "__Inter_d65c78, __Inter_Fallback_d65c78, sans-serif" → ['Inter', 'sans-serif']
export function cssFamilies(stack) {
  return stack.split(',').map((f) => f.trim().replace(/^["']|["']$/g, ''))
    .map((f) => { const m = f.match(/^__(.+?)_(Fallback_)?[0-9a-f]{5,}$/i); return m ? (m[2] ? null : m[1].replace(/_/g, ' ')) : f; })
    .filter(Boolean);
}

export function styleWeight(style) {
  const s = style.toLowerCase().replace(/[\s_-]/g, '');
  const w = /thin|hairline/.test(s) ? 100 : /(extra|ultra)light/.test(s) ? 200 : /light/.test(s) ? 300
    : /(semi|demi)bold/.test(s) ? 600 : /(extra|ultra)bold|heavy/.test(s) ? 800 : /black/.test(s) ? 900
    : /bold/.test(s) ? 700 : /medium/.test(s) ? 500 : 400;
  return { w, it: /italic|oblique/.test(s) };
}

// Pick the closest style of `family` for a CSS weight/italic.
export function pickStyle(styles, weight, italic) {
  let best = null, bestScore = Infinity;
  for (const st of styles) {
    const { w, it } = styleWeight(st);
    const score = Math.abs(w - weight) + (it !== italic ? 1000 : 0) + (/variable|condensed|expanded|narrow|wide|display/i.test(st) ? 50 : 0);
    if (score < bestScore) { bestScore = score; best = st; }
  }
  return best;
}

// available: { lowercased family: { family, styles[] } }
// Names a site uses for a family Figma knows under another name:
// "GeistSans" → "Geist Sans" → "Geist", "sohne-var" → "sohne".
export function familyCandidates(f) {
  const out = [f];
  const add = (x) => { x = x.trim(); if (x && !out.includes(x)) out.push(x); };
  const base = f.replace(/[-_ ]?(variable|var|vf)$/i, '');
  add(base);
  const spaced = base.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[-_]/g, ' ');
  add(spaced);
  add(spaced.replace(/ (sans|text|display)$/i, ''));
  return out;
}

export function resolveFont(stack, weight, italic, available) {
  const fams = cssFamilies(stack).flatMap((f) => (GENERIC.test(f) ? [f] : familyCandidates(f)));
  for (const f of fams) {
    if (GENERIC.test(f)) {
      if (/system-ui|-apple-system|blinkmacsystemfont|ui-sans-serif/i.test(f)) {
        for (const sys of ['sf pro text', 'sf pro', 'segoe ui', 'roboto']) if (available[sys]) return { family: available[sys].family, style: pickStyle(available[sys].styles, weight, italic), substituted: false };
      }
      continue;
    }
    const hit = available[f.toLowerCase()];
    if (hit) return { family: hit.family, style: pickStyle(hit.styles, weight, italic), substituted: false };
  }
  const inter = available.inter || { family: 'Inter', styles: ['Regular', 'Medium', 'Semi Bold', 'Bold'] };
  return { family: inter.family, style: pickStyle(inter.styles, weight, italic), substituted: cssFamilies(stack).find((f) => !GENERIC.test(f)) || null };
}

// ---------- snapshot → figma-ready tree ----------

function effectsOf(list) {
  return (list || []).map((e) => {
    if (e.type === 'bgblur') return { type: 'BACKGROUND_BLUR', radius: e.r, visible: true };
    if (e.type === 'blur') return { type: 'LAYER_BLUR', radius: e.r, visible: true };
    return { type: e.type === 'inner' ? 'INNER_SHADOW' : 'DROP_SHADOW', color: { r: e.c.r, g: e.c.g, b: e.c.b, a: e.c.a },
      offset: { x: e.x, y: e.y }, radius: e.blur, spread: e.spread, visible: true, blendMode: 'NORMAL', ...(e.type === 'inner' ? {} : { showShadowBehindNode: false }) };
  });
}

// Convert paints, fonts and images in place. images: raster id → [{x,y,w,h,data,mime}]
const outsideOf = (n, p) => p.x < n.x - 4 || p.y < n.y - 4 || p.x + p.w > n.x + n.w + 4 || p.y + p.h > n.y + n.h + 4;

export function finalizeTree(node, images, fontFor, isRoot = true) {
  if (node.k === 'frame') {
    node.fills = (node.fills || []).map((f) => (f.type === 'solid' ? solid(f.c) : linearGradientPaint(f, node.w, node.h)));
    if (node.stroke) node.stroke = { paint: solid(node.stroke.c), w: node.stroke.w, dashed: node.stroke.dashed, align: node.stroke.align || 'INSIDE' };
    node.effects = effectsOf(node.effects);
    // A captured background that reaches past its box (a glow from ::before
    // with a negative inset) paints behind the neighbouring sections on the
    // page. Inside its own frame it would cover them, so it moves one level
    // up, behind the siblings.
    const out = [], lift = [], lifted = [];
    for (const c of node.children) {
      if (c.k === 'raster') {
        const parts = images[c.id];
        if (!parts || !parts.length) continue;
        parts.forEach((p, i) => {
          const img = { k: 'img', name: c.name + (parts.length > 1 ? ` ${i + 1}` : ''), x: p.x, y: p.y, w: p.w, h: p.h, data: p.data, opacity: c.opacity };
          (outsideOf(node, img) && !isRoot && !node.clip ? lift : out).push(img);
        });
      } else {
        finalizeTree(c, images, fontFor, false);
        // still reaching past this frame too: keep moving up
        if (c.lift) { for (const img of c.lift) (!isRoot && !node.clip && outsideOf(node, img) ? lift : lifted).push(img); delete c.lift; }
        out.push(c);
      }
    }
    node.children = [...lifted, ...out];
    if (lift.length) node.lift = lift;
  } else if (node.k === 'text') {
    node.chars = node.segs.map((s) => s.t).join('');
    let at = 0;
    node.ranges = node.segs.map((s) => {
      const f = fontFor(s.st);
      const r = { s: at, e: at + s.t.length, font: { family: f.family, style: f.style }, size: s.st.size,
        fill: s.st.grad ? linearGradientPaint(s.st.grad, node.w, node.h) : solid(s.st.c),
        ls: s.st.ls, lh: s.st.lh, dec: s.st.dec, tc: s.st.tc };
      at += s.t.length;
      return r;
    });
    delete node.segs;
  }
  return node;
}

// The raster ids a tree refers to (to drop images that never got placed).
export function countNodes(node) {
  let n = 1;
  for (const c of node.children || []) n += countNodes(c);
  return n;
}

// Cut a frame's children into batches of at most `budget` JSON bytes. A child
// too big on its own is sent as an empty shell and its children follow.
export function planBatches(children, budget = 3_000_000) {
  const batches = [];
  let cur = [], size = 0;
  const flush = () => { if (cur.length) batches.push({ nodes: cur }); cur = []; size = 0; };
  for (const c of children) {
    const s = JSON.stringify(c).length;
    if (s > budget && c.k === 'frame' && c.children.length) {
      flush();
      batches.push({ nodes: [{ ...c, children: [] }], shellOf: c });
      continue;
    }
    if (size + s > budget) flush();
    cur.push(c); size += s;
  }
  flush();
  return batches;
}

// ---------- capture ----------

// Pixels for one raster job: the element alone on a transparent page, cut into
// pieces Figma keeps at full resolution, transparent edges trimmed, JPEG when
// the piece is opaque.
async function captureJob(page, job) {
  const scale = job.w * job.h > 1440 * 2400 ? 1 : 2;
  await page.eval(`(() => {
    document.querySelectorAll('[data-fc-t],[data-fc-sub],[data-fc-anc],[data-fc-notext]').forEach((e) => { e.removeAttribute('data-fc-t'); e.removeAttribute('data-fc-sub'); e.removeAttribute('data-fc-anc'); e.removeAttribute('data-fc-notext'); });
    const el = window.__fcEls[${job.id}];
    el.setAttribute('data-fc-t', '');
    ${job.mode === 'subtree' ? "el.setAttribute('data-fc-sub', '');" : ''}
    ${job.notext ? "el.setAttribute('data-fc-notext', '');" : ''}
    for (let a = el.parentElement; a; a = a.parentElement) a.setAttribute('data-fc-anc', '');
  })()`);
  const pieceH = Math.floor(MAX_IMG / scale);
  const parts = [];
  for (let y = job.y; y < job.y + job.h - 0.5; y += pieceH) {
    const h = Math.min(pieceH, job.y + job.h - y);
    const { data } = await page.send('Page.captureScreenshot', {
      format: 'png', captureBeyondViewport: true, fromSurface: true,
      clip: { x: job.x, y, width: Math.min(job.w, MAX_IMG / scale), height: h, scale },
    });
    const res = await page.eval(`new Promise((resolve) => {
      const i = new Image();
      i.onload = () => {
        const c = document.createElement('canvas'); c.width = i.width; c.height = i.height;
        const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(i, 0, 0);
        const d = x.getImageData(0, 0, c.width, c.height).data;
        let minX = c.width, minY = c.height, maxX = -1, maxY = -1, opaque = true;
        for (let yy = 0; yy < c.height; yy++) for (let xx = 0; xx < c.width; xx++) {
          const a = d[(yy * c.width + xx) * 4 + 3];
          if (a < 255) opaque = false;
          if (a > 3) { if (xx < minX) minX = xx; if (xx > maxX) maxX = xx; if (yy < minY) minY = yy; if (yy > maxY) maxY = yy; }
        }
        if (maxX < 0) return resolve(null);
        const o = document.createElement('canvas'); o.width = maxX - minX + 1; o.height = maxY - minY + 1;
        o.getContext('2d').drawImage(c, -minX, -minY);
        const url = opaque ? o.toDataURL('image/jpeg', 0.9) : o.toDataURL('image/png');
        resolve({ minX, minY, w: o.width, h: o.height, data: url.slice(url.indexOf(',') + 1) });
      };
      i.onerror = () => resolve(null);
      i.src = 'data:image/png;base64,${data}';
    })`);
    if (res) parts.push({ x: job.x + res.minX / scale, y: y + res.minY / scale, w: res.w / scale, h: res.h / scale, data: res.data });
  }
  return parts;
}

// Several small rasters in one screenshot: every job of a band is isolated at
// once, Chrome draws the band one time, and the page cuts the pieces out.
// Jobs in one band never overlap, so no piece shows its neighbour.
// 177 captures at ~95 ms became ~20.
const BAND = 1400;
export function planBands(jobs) {
  const small = jobs.filter((j) => j.h <= BAND && j.w * j.h <= 1440 * 1200).sort((a, b) => a.y - b.y);
  const big = jobs.filter((j) => !small.includes(j));
  const bands = [];
  let rest = small;
  while (rest.length) {
    const next = [];
    let band = null;
    for (const j of rest) {
      const hit = (o) => j.x < o.x + o.w && j.x + j.w > o.x && j.y < o.y + o.h && j.y + j.h > o.y;
      if (!band || j.y + j.h > band.y + BAND) { band = { y: j.y, jobs: [] }; bands.push(band); }
      if (band.jobs.some(hit)) next.push(j); else band.jobs.push(j);
    }
    rest = next;
  }
  for (const b of bands) b.h = Math.max(...b.jobs.map((j) => j.y + j.h)) - b.y;
  return { bands, big };
}

async function captureBand(page, band, pageW) {
  await page.eval(`(() => {
    document.querySelectorAll('[data-fc-t],[data-fc-sub],[data-fc-anc],[data-fc-notext]').forEach((e) => { e.removeAttribute('data-fc-t'); e.removeAttribute('data-fc-sub'); e.removeAttribute('data-fc-anc'); e.removeAttribute('data-fc-notext'); });
    for (const j of ${JSON.stringify(band.jobs.map((j) => ({ id: j.id, sub: j.mode === 'subtree', notext: !!j.notext })))}) {
      const el = window.__fcEls[j.id];
      el.setAttribute('data-fc-t', '');
      if (j.sub) el.setAttribute('data-fc-sub', '');
      if (j.notext) el.setAttribute('data-fc-notext', '');
      for (let a = el.parentElement; a; a = a.parentElement) a.setAttribute('data-fc-anc', '');
    }
  })()`);
  const scale = 2;
  const { data } = await page.send('Page.captureScreenshot', {
    format: 'png', captureBeyondViewport: true, fromSurface: true,
    clip: { x: 0, y: band.y, width: pageW, height: band.h, scale },
  });
  const cuts = band.jobs.map((j) => ({ id: j.id, x: Math.round(j.x * scale), y: Math.round((j.y - band.y) * scale), w: Math.max(1, Math.round(j.w * scale)), h: Math.max(1, Math.round(j.h * scale)) }));
  const res = await page.eval(`new Promise((resolve) => {
    const i = new Image();
    i.onload = () => {
      const out = {};
      for (const c of ${JSON.stringify(cuts)}) {
        const cv = document.createElement('canvas'); cv.width = c.w; cv.height = c.h;
        const x = cv.getContext('2d', { willReadFrequently: true }); x.drawImage(i, -c.x, -c.y);
        const d = x.getImageData(0, 0, c.w, c.h).data;
        let minX = c.w, minY = c.h, maxX = -1, maxY = -1, opaque = true;
        for (let yy = 0; yy < c.h; yy++) for (let xx = 0; xx < c.w; xx++) {
          const a = d[(yy * c.w + xx) * 4 + 3];
          if (a < 255) opaque = false;
          if (a > 3) { if (xx < minX) minX = xx; if (xx > maxX) maxX = xx; if (yy < minY) minY = yy; if (yy > maxY) maxY = yy; }
        }
        if (maxX < 0) { out[c.id] = null; continue; }
        const o = document.createElement('canvas'); o.width = maxX - minX + 1; o.height = maxY - minY + 1;
        o.getContext('2d').drawImage(cv, -minX, -minY);
        const url = opaque ? o.toDataURL('image/jpeg', 0.9) : o.toDataURL('image/png');
        out[c.id] = { minX, minY, w: o.width, h: o.height, data: url.slice(url.indexOf(',') + 1) };
      }
      resolve(out);
    };
    i.onerror = () => resolve({});
    i.src = 'data:image/png;base64,${data}';
  })`);
  const images = {};
  for (const j of band.jobs) {
    const r = res[j.id];
    images[j.id] = r ? [{ x: j.x + r.minX / scale, y: j.y + r.minY / scale, w: r.w / scale, h: r.h / scale, data: r.data }] : [];
  }
  return images;
}

// ---------- the whole pipeline on the Chrome side ----------

const SETTLE_JS = `(async () => { await new Promise((r) => setTimeout(r, 500));
  for (const a of document.getAnimations()) { try { a.finish(); } catch { try { a.pause(); a.currentTime = 0; } catch {} } }
  await new Promise((r) => setTimeout(r, 200)); return true; })()`;

// Put the page into its own dark theme. Returns how ('system', 'toggle',
// 'class') or null when the site has none.
export async function switchToDark(page) {
  await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
  const how = await page.eval(DARK_THEME_JS);
  if (how) await page.eval(SETTLE_JS);
  return how;
}

// light → dark color pairs of a page's own dark theme, per use
export async function themePairs(page, { prepared } = {}) {
  if (!prepared) await page.eval(PREPARE_JS);
  await page.eval(SNAPSHOT_JS({}));
  await page.eval(PAIR_LIGHT_JS);
  const how = await switchToDark(page);
  if (!how) return { how: null, pairs: [] };
  return { how, pairs: await page.eval(PAIR_JS) };
}

export async function snapshotUrl(page, { maxNodes, theme, prepared, themeApplied: already, onProgress = () => {} } = {}) {
  onProgress('Loading every section of the page');
  if (!prepared) await page.eval(PREPARE_JS);
  let themeApplied = already || null;
  if (theme === 'dark' && !already) {
    onProgress('Switching the page to its dark theme');
    themeApplied = await switchToDark(page);
  }
  onProgress('Reading boxes, text and icons');
  const snap = await page.eval(SNAPSHOT_JS({ maxNodes }));
  await page.send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });
  await page.eval(`(() => { const s = document.createElement('style'); s.id = '__fc_iso'; s.textContent = ${JSON.stringify(ISOLATE_CSS)}; document.head.appendChild(s); })()`);
  const images = {};
  const { bands, big } = planBands(snap.rasters);
  let done = 0;
  const total = snap.rasters.length;
  for (const b of bands) {
    onProgress(`Capturing images ${done + 1}/${total}`);
    try { Object.assign(images, await captureBand(page, b, snap.pageW)); }
    catch { for (const j of b.jobs) { try { images[j.id] = await captureJob(page, j); } catch { images[j.id] = []; } } }
    done += b.jobs.length;
  }
  for (const job of big) {
    onProgress(`Capturing images ${++done}/${total}`);
    try { images[job.id] = await captureJob(page, job); } catch { images[job.id] = []; }
  }
  return { snap, images, themeApplied };
}

// ---------- the Figma side ----------

// Runs inside Figma. DATA = { parentId, px, py, fonts: [{family, style}], nodes }
export const BUILDER_JS = `
const DATA = __DATA__;
const parent = DATA.parentId ? await figma.getNodeByIdAsync(DATA.parentId) : null;
const loaded = new Set();
for (const f of DATA.fonts) { try { await figma.loadFontAsync(f); loaded.add(f.family + '|' + f.style); } catch (e) {} }
const safeFont = (f) => loaded.has(f.family + '|' + f.style) ? f : { family: 'Inter', style: 'Regular' };
if (!loaded.has('Inter|Regular')) { await figma.loadFontAsync({ family: 'Inter', style: 'Regular' }); loaded.add('Inter|Regular'); }
const errors = [];
const imgCache = {};
function place(n, node, par, px, py) {
  par.appendChild(node);
  node.x = n.x - px; node.y = n.y - py;
  if (n.name) node.name = n.name;
  if (n.opacity !== undefined && n.opacity !== null) node.opacity = n.opacity;
  if (n.blend) { try { node.blendMode = n.blend; } catch (e) {} }
}
async function make(n, par, px, py) {
  try {
    if (n.k === 'frame') {
      const f = figma.createFrame();
      f.resize(Math.max(n.w, 0.01), Math.max(n.h, 0.01));
      f.fills = n.fills || [];
      f.clipsContent = !!n.clip;
      if (n.radius) { const [a, b, c, d] = n.radius; if (a === b && b === c && c === d) f.cornerRadius = a; else { f.topLeftRadius = a; f.topRightRadius = b; f.bottomRightRadius = c; f.bottomLeftRadius = d; } }
      if (n.stroke) {
        f.strokes = [n.stroke.paint]; f.strokeAlign = n.stroke.align || 'INSIDE';
        const [t, r, b, l] = n.stroke.w;
        if (t === r && r === b && b === l) f.strokeWeight = t;
        else { f.strokeTopWeight = t; f.strokeRightWeight = r; f.strokeBottomWeight = b; f.strokeLeftWeight = l; }
        if (n.stroke.dashed) f.dashPattern = [Math.max(2, t * 2), Math.max(2, t * 2)];
      }
      if (n.effects && n.effects.length) { try { f.effects = n.effects; } catch (e) { errors.push('effects ' + n.name + ': ' + e.message); } }
      place(n, f, par, px, py);
      for (const c of n.children || []) await make(c, f, n.x, n.y);
      return f;
    }
    if (n.k === 'text') {
      const t = figma.createText();
      t.fontName = safeFont(n.ranges[0].font);
      t.characters = n.chars;
      for (const r of n.ranges) {
        if (r.e <= r.s) continue;
        t.setRangeFontName(r.s, r.e, safeFont(r.font));
        t.setRangeFontSize(r.s, r.e, Math.max(1, r.size));
        t.setRangeFills(r.s, r.e, [r.fill]);
        if (r.ls) t.setRangeLetterSpacing(r.s, r.e, { unit: 'PIXELS', value: r.ls });
        t.setRangeLineHeight(r.s, r.e, r.lh ? { unit: 'PIXELS', value: r.lh } : { unit: 'AUTO' });
        if (r.dec) t.setRangeTextDecoration(r.s, r.e, r.dec);
        if (r.tc) t.setRangeTextCase(r.s, r.e, r.tc);
      }
      t.textAlignHorizontal = n.align;
      place(n, t, par, px, py);
      if (n.lines <= 1) {
        t.textAutoResize = 'WIDTH_AND_HEIGHT';
        const cx = n.x - px;
        t.x = n.align === 'CENTER' ? cx + n.w / 2 - t.width / 2 : n.align === 'RIGHT' ? cx + n.w - t.width : cx;
      } else {
        let w = Math.ceil(n.w) + Math.max(2, n.w * 0.01);
        t.resize(w, Math.max(1, n.h));
        t.textAutoResize = 'HEIGHT';
        // Figma sets some fonts a hair wider than Chrome; widen until the
        // text has as many lines as on the page (never more than 15 %)
        const lh = n.ranges[0].lh;
        const target = lh ? n.lines * lh + 0.5 : n.h * (1 + 0.6 / n.lines);
        let ww = w;
        while (t.height > target && ww < n.w * 1.15) { ww += Math.max(1, n.w * 0.01); t.resize(ww, t.height); t.textAutoResize = 'HEIGHT'; }
        w = ww;
        t.x = n.align === 'CENTER' ? n.x - px - (w - n.w) / 2 : n.align === 'RIGHT' ? n.x - px - (w - n.w) : n.x - px;
      }
      return t;
    }
    if (n.k === 'svg') {
      let s;
      try { s = figma.createNodeFromSvg(n.svg); } catch (e) { errors.push('svg ' + n.name + ': ' + e.message); return null; }
      s.resize(Math.max(n.w, 0.01), Math.max(n.h, 0.01));
      place(n, s, par, px, py);
      return s;
    }
    if (n.k === 'img') {
      const r = figma.createRectangle();
      r.resize(Math.max(n.w, 0.01), Math.max(n.h, 0.01));
      const hash = imgCache[n.data.length + n.data.slice(0, 64) + n.data.slice(-64)] ||= figma.createImage(figma.base64Decode(n.data)).hash;
      r.fills = [{ type: 'IMAGE', scaleMode: 'FILL', imageHash: hash }];
      place(n, r, par, px, py);
      return r;
    }
  } catch (e) { errors.push((n.k || '?') + ' ' + (n.name || '') + ': ' + e.message); }
  return null;
}
const made = [];
let host = parent;
if (!host) {
  // the page frame: right of everything on the canvas
  let x = 0;
  for (const c of figma.currentPage.children) x = Math.max(x, c.x + c.width + 100);
  const at = DATA.place || { x, y: 0 };
  host = figma.currentPage;
  for (const n of DATA.nodes) { const f = await make(n, host, -at.x, -at.y); if (f) { made.push(f.id); if (DATA.source) f.setSharedPluginData('figma_cli', 'source', JSON.stringify(DATA.source)); } }
  if (made[0]) { const f = await figma.getNodeByIdAsync(made[0]); figma.viewport.scrollAndZoomIntoView([f]); }
} else {
  for (const n of DATA.nodes) { const f = await make(n, host, DATA.px, DATA.py); if (f) made.push(f.id); }
}
return { made, errors: errors.slice(0, 20), errorCount: errors.length };
`;

export const builderCode = (data) => BUILDER_JS.replace('__DATA__', () => JSON.stringify(data));
