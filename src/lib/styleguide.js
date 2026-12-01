// styleguide + dark-mode: read a frame's design language, turn it into
// variables (Light + Dark), text styles and effect styles, bind the frame to
// them, lay out a styleguide page, and make dark copies.
//
// Every *_JS string runs inside Figma with DATA injected by inject().
import { toOklch, toHex, fromHex, darkVariant, clusterColors, labDistance } from './color-math.js';

export const inject = (code, data) => code.replace('__DATA__', () => JSON.stringify(data));

// ---------- 1. analysis (read only) ----------

export const ANALYZE_JS = `
const DATA = __DATA__;
const root = await figma.getNodeByIdAsync(DATA.id);
if (!root) throw new Error('Frame not found: ' + DATA.id);
const hex = (c) => '#' + [c.r, c.g, c.b].map((x) => Math.round(x * 255).toString(16).padStart(2, '0')).join('');
const colors = {};
const add = (p, kind, w) => {
  if (!p || p.visible === false || p.type !== 'SOLID') return;
  const k = hex(p.color);
  const e = colors[k] || (colors[k] = { hex: k, area: 0, text: 0, stroke: 0, grad: 0 });
  e[kind] += w;
};
const types = {}, radii = {}, shadows = {}, grads = [];
const picks = { buttons: [], tags: [], cards: [], icons: [] };
const sigs = new Set();
let count = 0;
const radiusOf = (n) => (typeof n.cornerRadius === 'number' ? n.cornerRadius : n.topLeftRadius) || 0;
const lhKey = (lh) => lh.unit === 'PIXELS' ? Math.round(lh.value * 10) / 10 + 'px' : lh.unit === 'PERCENT' ? Math.round(lh.value) + '%' : 'auto';
const lsKey = (ls) => ls.unit === 'PIXELS' ? Math.round(ls.value * 100) / 100 + 'px' : Math.round(ls.value * 100) / 100 + '%';
function pick(kind, n, sig, max) {
  if (picks[kind].length >= max || sigs.has(kind + sig)) return;
  sigs.add(kind + sig);
  picks[kind].push(n.id);
}
function classify(n) {
  const fills = (Array.isArray(n.fills) ? n.fills : []).filter((f) => f.visible !== false && f.type !== 'IMAGE');
  const strokes = Array.isArray(n.strokes) ? n.strokes : [];
  const fx = (n.effects || []).filter((e) => e.visible !== false);
  const kids = 'children' in n ? n.children : [];
  const r = radiusOf(n);
  const w = n.width, h = n.height;
  // icons: small, only vectors inside
  if (w >= 10 && w <= 48 && h >= 10 && h <= 48 && kids.length && n.findAll((d) => d.type === 'TEXT' || (Array.isArray(d.fills) && d.fills.some((f) => f.type === 'IMAGE'))).length === 0 &&
      n.findAll(() => true).every((d) => /VECTOR|GROUP|BOOLEAN_OPERATION|ELLIPSE|RECTANGLE|LINE|STAR|POLYGON|FRAME/.test(d.type))) {
    pick('icons', n, n.name + Math.round(w), 24);
    return;
  }
  if (!fills.length && !strokes.length && !fx.length) return;
  const fillKey = fills[0] && fills[0].type === 'SOLID' ? hex(fills[0].color) : fills[0] ? fills[0].type : 'none';
  if (h >= 28 && h <= 64 && w <= 360 && w >= 48) {
    const t = n.findAll((d) => d.type === 'TEXT');
    if (t.length >= 1 && t.length <= 2 && t.every((x) => x.characters.length <= 32)) pick('buttons', n, [fillKey, Math.round(h / 4), Math.round(r / 4), strokes.length].join(), 10);
  } else if (h >= 16 && h < 28 && w <= 240) {
    const t = n.findAll((d) => d.type === 'TEXT');
    if (t.length === 1 && t[0].characters.length <= 24) pick('tags', n, [fillKey, Math.round(r / 4)].join(), 12);
  } else if (w >= 160 && w <= 720 && h >= 100 && h <= 640 && r >= 8 && (fills.length || fx.length)) {
    if (n.findAll((d) => d.type === 'TEXT').length >= 2) pick('cards', n, [fillKey, Math.round(w / 40), Math.round(h / 40)].join(), 6);
  }
}
async function walk(n, depth) {
  if (n.visible === false) return;
  count++;
  if (n.type === 'TEXT') {
    for (const s of n.getStyledTextSegments(['fontName', 'fontSize', 'lineHeight', 'letterSpacing', 'fills'])) {
      const len = s.characters.trim().length;
      if (!len) continue;
      for (const f of s.fills) add(f, 'text', len);
      const k = [s.fontName.family, s.fontName.style, s.fontSize, lhKey(s.lineHeight), lsKey(s.letterSpacing)].join('|');
      const t = types[k] || (types[k] = { key: k, family: s.fontName.family, style: s.fontName.style, size: s.fontSize, lineHeight: s.lineHeight, letterSpacing: s.letterSpacing, chars: 0, sample: '' });
      t.chars += len;
      const txt = s.characters.replace(/\\s+/g, ' ').trim();
      if ((txt.length > t.sample.length && txt.length <= 64) || !t.sample) t.sample = txt.length > 64 ? txt.slice(0, 64).replace(/\\s\\S*$/, '') : txt;
    }
  } else if (Array.isArray(n.fills)) {
    const glyph = /VECTOR|BOOLEAN_OPERATION|STAR|POLYGON|LINE/.test(n.type);
    for (const f of n.fills) {
      if (f.visible === false) continue;
      if (f.type === 'SOLID') add(f, glyph ? 'text' : 'area', glyph ? 4 : n.width * n.height);
      else if (f.type.startsWith('GRADIENT')) {
        for (const st of f.gradientStops) add({ type: 'SOLID', color: st.color }, 'grad', 1);
        const k = JSON.stringify(f.gradientStops.map((s) => [hex(s.color), Math.round(s.color.a * 100)]));
        if (grads.length < 8 && !grads.some((g) => g.k === k)) grads.push({ k, id: n.id });
      }
    }
  }
  if (Array.isArray(n.strokes)) for (const f of n.strokes) add(f, /FRAME|RECTANGLE|ELLIPSE|COMPONENT|INSTANCE/.test(n.type) ? 'stroke' : 'text', 1);
  if (n.effects && n.effects.length) {
    const sh = n.effects.filter((e) => e.visible !== false && (e.type === 'DROP_SHADOW' || e.type === 'INNER_SHADOW'));
    if (sh.length) {
      const k = JSON.stringify(sh.map((e) => [e.type, e.offset.x, e.offset.y, e.radius, e.spread || 0, hex(e.color), Math.round(e.color.a * 100)]));
      (shadows[k] || (shadows[k] = { key: k, effects: sh, count: 0 })).count++;
    }
  }
  if ((n.type === 'FRAME' || n.type === 'RECTANGLE') && depth > 0) { const r = Math.round(radiusOf(n)); if (r > 0) radii[r] = (radii[r] || 0) + 1; }
  if (n.type === 'FRAME' && depth > 0) classify(n);
  if ('children' in n) for (const c of n.children) await walk(c, depth + 1);
}
await walk(root, 0);
const bg = Array.isArray(root.fills) && root.fills[0] && root.fills[0].type === 'SOLID' ? hex(root.fills[0].color) : null;
let source = null;
try { source = JSON.parse(root.getSharedPluginData('figma_cli', 'source') || 'null'); } catch (e) {}
return { id: root.id, name: root.name, x: root.x, y: root.y, w: root.width, h: root.height, bg, count, source,
  colors: Object.values(colors), types: Object.values(types), radii, shadows: Object.values(shadows).sort((a, b) => b.count - a.count).slice(0, 6),
  grads: grads.map((g) => g.id), picks };
`;

// ---------- 2. planning (Node) ----------

export function shortName(name) {
  const s = name.split(/\s+[|–—-]\s+/)[0].trim();
  return (s.length > 40 ? s.slice(0, 40).replace(/\s\S*$/, '') : s) || 'Page';
}

const ROLE_CAP = { bg: 14, text: 10, border: 6, accent: 12 };

export function roleOf(c) {
  const { C } = toOklch(c);
  if (c.text > 0 && c.text * 400 >= c.area) return 'text';
  if (c.area === 0 && c.stroke > 0 && !c.grad) return 'border';
  if (C > 0.09) return 'accent';
  return 'bg';
}

// colors from the analysis → tokens { name, role, light hex, dark hex } and a
// map from every seen hex to its token (or to a dark hex when it got none)
export function planColors(analysis, pairs = []) {
  // One color can be text in one place and a surface in another (white text
  // on a dark button, white cards). Each use gets its own token, because the
  // two need different dark values.
  const pageL = toOklch(fromHex(analysis.bg || '#ffffff')).L;
  const uses = [];
  for (const c of analysis.colors) {
    const rgb = fromHex(c.hex);
    const C = toOklch(rgb).C;
    if (c.text) uses.push({ ...rgb, hex: c.hex, kind: 'text', role: 'text', weight: c.text });
    if (c.area || c.grad) uses.push({ ...rgb, hex: c.hex, kind: 'fill', role: C > 0.09 ? 'accent' : 'bg', weight: c.area / 1e4 + c.grad });
    if (c.stroke) uses.push({ ...rgb, hex: c.hex, kind: 'stroke', role: 'border', weight: c.stroke * 4 });
  }
  // the site's own dark theme: light hex → dark hex votes, per use
  const votes = { text: {}, fill: {}, stroke: {} };
  for (const [kind, light, dark] of pairs) { const v = votes[kind][light] || (votes[kind][light] = {}); v[dark] = (v[dark] || 0) + 1; }
  const top = (v) => (v ? Object.entries(v).sort((a, b) => b[1] - a[1])[0][0] : null);
  const kindOf = { text: 'text', bg: 'fill', accent: 'fill', border: 'stroke' };
  const voted = (role, members) => {
    const sum = {};
    for (const h of members) for (const [d, n] of Object.entries(votes[kindOf[role]][h] || {})) sum[d] = (sum[d] || 0) + n;
    return top(Object.keys(sum).length ? sum : null);
  };
  const tokens = [];
  for (const role of ['bg', 'text', 'border', 'accent']) {
    const cl = clusterColors(uses.filter((u) => u.role === role)).sort((a, b) => b.weight - a.weight).slice(0, ROLE_CAP[role]);
    let n = 0;
    for (const c of cl) {
      const name = role === 'bg' && analysis.bg && c.members.some((m) => m.hex === analysis.bg) && !tokens.some((t) => t.name === 'bg/page') ? 'bg/page' : `${role}/${++n}`;
      const light = { r: c.r, g: c.g, b: c.b };
      const members = c.members.map((m) => m.hex);
      tokens.push({ name, role, light: toHex(light), dark: voted(role, members) || toHex(darkVariant(light, role, pageL)), fromSite: !!voted(role, members), members, weight: c.weight });
    }
  }
  // text: the strongest contrast to the page is primary, text lighter than
  // the page (on dark buttons and panels) is inverse
  const Lof = (t) => toOklch(fromHex(t.light)).L;
  const texts = tokens.filter((t) => t.role === 'text');
  const onPage = texts.filter((t) => !(pageL > 0.5 && Lof(t) > pageL - 0.08) && !(pageL <= 0.5 && Lof(t) < pageL + 0.08))
    .sort((a, b) => Math.abs(Lof(b) - pageL) - Math.abs(Lof(a) - pageL));
  const inverse = texts.filter((t) => !onPage.includes(t)).sort((a, b) => b.weight - a.weight);
  const tnames = ['text/primary', 'text/secondary', 'text/tertiary'];
  onPage.forEach((t, i) => { t.name = tnames[i] || `text/${i - 2}`; });
  inverse.forEach((t, i) => { t.name = i ? `text/inverse-${i + 1}` : 'text/inverse'; });
  const order = { bg: 0, text: 1, border: 2, accent: 3 };
  const tRank = (n) => ['text/primary', 'text/secondary', 'text/tertiary'].includes(n) ? ['text/primary', 'text/secondary', 'text/tertiary'].indexOf(n) : /inverse/.test(n) ? 9 : 5;
  tokens.sort((a, b) => order[a.role] - order[b.role] || (a.name === 'bg/page' ? -1 : b.name === 'bg/page' ? 1 : 0) ||
    (a.role === 'text' ? tRank(a.name) - tRank(b.name) || a.name.localeCompare(b.name, undefined, { numeric: true }) : b.weight - a.weight));

  // hex → token name (to bind) and hex → dark hex (to map what is not bound), per use
  const bindMap = { text: {}, fill: {}, stroke: {} }, darkMap = { text: {}, fill: {}, stroke: {} };
  const rolesFor = { text: ['text'], fill: ['bg', 'accent'], stroke: ['border'] };
  for (const u of uses) {
    const pool = tokens.filter((t) => rolesFor[u.kind].includes(t.role));
    let best = pool.find((t) => t.members.includes(u.hex));
    if (!best) {
      let d = 0.03;
      for (const t of pool) { const dd = labDistance(fromHex(t.light), u); if (dd < d) { d = dd; best = t; } }
    }
    if (best) bindMap[u.kind][u.hex] = best.name;
    darkMap[u.kind][u.hex] = top(votes[u.kind][u.hex]) || (best ? best.dark : toHex(darkVariant(u, u.role, pageL)));
  }
  // dark hex → token, to bind a page rebuilt in the site's dark theme
  const darkBindMap = { text: {}, fill: {}, stroke: {} };
  for (const [kind, light, dark] of pairs) if (bindMap[kind][light] && !darkBindMap[kind][dark]) darkBindMap[kind][dark] = bindMap[kind][light];
  return { tokens, bindMap, darkMap, darkBindMap };
}

const WEIGHTS = [[/thin|hairline/i, 'thin'], [/extra ?light|ultra ?light/i, 'extralight'], [/light/i, 'light'], [/semi ?bold|demi ?bold/i, 'semibold'],
  [/extra ?bold|ultra ?bold|heavy/i, 'extrabold'], [/black/i, 'black'], [/bold/i, 'bold'], [/medium/i, 'medium']];
export const weightWord = (style) => (WEIGHTS.find(([re]) => re.test(style)) || [null, 'regular'])[1];
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

// text styles: the most used combinations, named by size and weight
export function planTypes(analysis, prefix) {
  const pool = analysis.types.filter((t) => t.chars >= 3);
  const byUse = [...pool].sort((a, b) => b.chars - a.chars).slice(0, 12);
  const biggest = [...pool].sort((a, b) => b.size - a.size).slice(0, 3);
  const keep = [...new Set([...biggest, ...byUse])].sort((a, b) => b.size - a.size || b.chars - a.chars);
  const bucket = (s) => (s >= 48 ? 'Display' : s >= 34 ? 'Heading XL' : s >= 26 ? 'Heading L' : s >= 21 ? 'Heading M' : s >= 18 ? 'Heading S' : s >= 16 ? 'Body L' : s >= 14 ? 'Body' : s >= 12 ? 'Body S' : 'Caption');
  const used = new Set();
  return keep.map((t) => {
    const base = `${bucket(t.size)}/${cap(weightWord(t.style))}`;
    let name = base;
    if (used.has(name)) name = `${base} ${Math.round(t.size)}`;
    if (used.has(name)) name = `${base} ${Math.round(t.size)} ${t.family}`;
    for (let i = 2; used.has(name); i++) name = `${base} ${Math.round(t.size)} (${i})`;
    used.add(name);
    return { ...t, name, full: `${prefix}/${name}` };
  });
}

// ---------- 3. tokens in Figma ----------

export const TOKENS_JS = `
const DATA = __DATA__;
const rgb = (h) => ({ r: parseInt(h.slice(1, 3), 16) / 255, g: parseInt(h.slice(3, 5), 16) / 255, b: parseInt(h.slice(5, 7), 16) / 255 });
let coll = (await figma.variables.getLocalVariableCollectionsAsync()).find((c) => c.name === DATA.collection);
if (!coll) coll = figma.variables.createVariableCollection(DATA.collection);
if (DATA.frameId) coll.setSharedPluginData('figma_cli', 'frame', DATA.frameId);
const light = coll.modes[0];
if (light.name !== 'Light') coll.renameMode(light.modeId, 'Light');
let dark = coll.modes.find((m) => m.name === 'Dark');
let darkError = null;
if (!dark) { try { coll.addMode('Dark'); dark = coll.modes.find((m) => m.name === 'Dark'); } catch (e) { darkError = e.message; } }
const existing = {};
for (const id of coll.variableIds) { const v = await figma.variables.getVariableByIdAsync(id); if (v) existing[v.name] = v; }
const vars = {};
for (const t of DATA.tokens) {
  const v = existing[t.name] || figma.variables.createVariable(t.name, coll, 'COLOR');
  v.setValueForMode(light.modeId, rgb(t.light));
  if (dark) v.setValueForMode(dark.modeId, rgb(t.dark));
  v.scopes = t.role === 'text' ? ['TEXT_FILL'] : t.role === 'border' ? ['STROKE_COLOR'] : t.role === 'bg' ? ['FRAME_FILL', 'SHAPE_FILL'] : ['ALL_FILLS', 'STROKE_COLOR'];
  vars[t.name] = v.id;
}
const textStyles = {};
const localText = await figma.getLocalTextStylesAsync();
for (const t of DATA.types) {
  try {
    await figma.loadFontAsync({ family: t.family, style: t.style });
    const s = localText.find((x) => x.name === t.full) || figma.createTextStyle();
    s.name = t.full;
    s.fontName = { family: t.family, style: t.style };
    s.fontSize = t.size;
    s.lineHeight = t.lineHeight;
    s.letterSpacing = t.letterSpacing;
    textStyles[t.key] = s.id;
  } catch (e) {}
}
const effectStyles = {};
const localFx = await figma.getLocalEffectStylesAsync();
DATA.shadows.forEach((sh, i) => {
  const name = DATA.prefix + '/Shadow ' + (i + 1);
  const s = localFx.find((x) => x.name === name) || figma.createEffectStyle();
  s.name = name;
  s.effects = sh.effects;
  effectStyles[sh.key] = s.id;
});
return { collectionId: coll.id, lightModeId: light.modeId, darkModeId: dark ? dark.modeId : null, darkError, vars, textStyles, effectStyles };
`;

// ---------- 4. bind the frame to the tokens ----------

export const BIND_JS = `
const DATA = __DATA__;
const hex = (c) => '#' + [c.r, c.g, c.b].map((x) => Math.round(x * 255).toString(16).padStart(2, '0')).join('');
const varCache = {};
const getVar = async (h, use) => { const id = DATA.vars[DATA.bindMap[use][h]]; if (!id) return null; return varCache[id] || (varCache[id] = await figma.variables.getVariableByIdAsync(id)); };
const USE = { text: 'text', fills: 'fill', strokes: 'stroke' };
const lhKey = (lh) => lh.unit === 'PIXELS' ? Math.round(lh.value * 10) / 10 + 'px' : lh.unit === 'PERCENT' ? Math.round(lh.value) + '%' : 'auto';
const lsKey = (ls) => ls.unit === 'PIXELS' ? Math.round(ls.value * 100) / 100 + 'px' : Math.round(ls.value * 100) / 100 + '%';
const stats = { fills: 0, strokes: 0, text: 0, textStyles: 0, effects: 0, errors: 0 };
// a paint bound to an earlier run of this collection is bound again
const collOf = {};
const ours = async (p) => {
  const b = p.boundVariables && p.boundVariables.color;
  if (!b) return true;
  if (!(b.id in collOf)) { const v = await figma.variables.getVariableByIdAsync(b.id); collOf[b.id] = v ? v.variableCollectionId : 'gone'; }
  return collOf[b.id] === DATA.collectionId || collOf[b.id] === 'gone'; // a deleted variable: bind again
};
async function bindPaints(paints, kind) {
  let changed = false;
  const out = [];
  for (const p of paints) {
    // Figma forces a bound paint to 100 % opacity: a 5 % hairline would turn
    // into a solid border, so translucent paints keep their own color
    if (p.type === 'SOLID' && (p.opacity === undefined || p.opacity >= 0.99) && await ours(p)) {
      const v = await getVar(hex(p.color), USE[kind]);
      if (v) { out.push(figma.variables.setBoundVariableForPaint(p, 'color', v)); changed = true; stats[kind]++; continue; }
    }
    out.push(p);
  }
  return changed ? out : null;
}
async function walk(n) {
  try {
    if (n.type === 'TEXT') {
      await Promise.all(n.getRangeAllFontNames(0, n.characters.length).map((f) => figma.loadFontAsync(f)));
      for (const s of n.getStyledTextSegments(['fills', 'fontName', 'fontSize', 'lineHeight', 'letterSpacing'])) {
        const k = [s.fontName.family, s.fontName.style, s.fontSize, lhKey(s.lineHeight), lsKey(s.letterSpacing)].join('|');
        if (DATA.textStyles[k]) { await n.setRangeTextStyleIdAsync(s.start, s.end, DATA.textStyles[k]); stats.textStyles++; }
        const f = await bindPaints(s.fills, 'text');
        if (f) n.setRangeFills(s.start, s.end, f);
      }
    } else if (Array.isArray(n.fills) && n.fills.length) {
      const f = await bindPaints(n.fills, /VECTOR|BOOLEAN_OPERATION|STAR|POLYGON|LINE/.test(n.type) ? 'text' : 'fills');
      if (f) n.fills = f;
    }
    if (Array.isArray(n.strokes) && n.strokes.length) { const s = await bindPaints(n.strokes, /FRAME|RECTANGLE|ELLIPSE|COMPONENT|INSTANCE/.test(n.type) ? 'strokes' : 'text'); if (s) n.strokes = s; }
    if (n.effects && n.effects.length && !n.effectStyleId) {
      const sh = n.effects.filter((e) => e.visible !== false && (e.type === 'DROP_SHADOW' || e.type === 'INNER_SHADOW'));
      if (sh.length === n.effects.length) {
        const k = JSON.stringify(sh.map((e) => [e.type, e.offset.x, e.offset.y, e.radius, e.spread || 0, hex(e.color), Math.round(e.color.a * 100)]));
        if (DATA.effectStyles[k]) { await n.setEffectStyleIdAsync(DATA.effectStyles[k]); stats.effects++; }
      }
    }
  } catch (e) { stats.errors++; }
  if ('children' in n) for (const c of n.children) await walk(c);
}
for (const r of DATA.roots || [DATA.id]) await walk(await figma.getNodeByIdAsync(r));
// variables of this collection the new run no longer has
const keep = new Set(Object.values(DATA.vars));
const coll = await figma.variables.getVariableCollectionByIdAsync(DATA.collectionId);
for (const id of coll.variableIds) if (!keep.has(id)) { const v = await figma.variables.getVariableByIdAsync(id); if (v) { v.remove(); stats.removed = (stats.removed || 0) + 1; } }
return stats;
`;

// ---------- 5. the styleguide page (JSX for render) ----------

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/[{}]/g, '');

export function styleguideJsx({ prefix, source, tokens, types, radii, shadows, grads, picks, darkModes }) {
  const has = (n) => tokens.some((t) => t.name === n);
  const v = (n, fb) => (has(n) ? `var:${n}` : fb);
  const head = [...types].sort((a, b) => b.size - a.size)[0] || { family: 'Inter', style: 'Bold' };
  const body = [...types].sort((a, b) => b.chars - a.chars)[0] || { family: 'Inter', style: 'Regular' };
  const H = `font="${esc(head.family)}"`, B = `font="${esc(body.family)}"`;
  const ink = v('text/primary', '#111111'), sub = v('text/secondary', ink);
  const L = (t) => toOklch(fromHex(t.light));
  const pageT = tokens.find((t) => t.name === 'bg/page');
  const pL = pageT ? L(pageT).L : 1;
  // dividers: a neutral border; cards: the neutral surface closest to the page
  const lineT = tokens.filter((t) => t.role === 'border' && L(t).C < 0.04)[0] ||
    tokens.filter((t) => t.role === 'bg' && t !== pageT && L(t).C < 0.04 && Math.abs(L(t).L - pL) > 0.04 && Math.abs(L(t).L - pL) < 0.25)[0];
  const line = lineT ? `var:${lineT.name}` : (pL > 0.5 ? '#e5e5e5' : '#333333');
  const card = tokens.filter((t) => t.role === 'bg' && t !== pageT && L(t).C < 0.04 && Math.abs(L(t).L - pL) >= 0.008 && Math.abs(L(t).L - pL) < 0.12)
    .sort((a, b) => (L(b).L > pL) - (L(a).L > pL) || (L(a).C > 0.015) - (L(b).C > 0.015) || Math.abs(L(b).L - pL) - Math.abs(L(a).L - pL))[0];
  const cardBg = card ? `var:${card.name}` : (pL > 0.5 ? '#ffffff' : '#1c1c1c');
  const rTop = Object.entries(radii).sort((a, b) => b[1] - a[1]).slice(0, 7).map(([r]) => +r).sort((a, b) => a - b);
  const cardR = rTop.find((r) => r >= 12 && r <= 28) || 16;

  const label = (n, t) => `<Frame flex="row" gap={16} items="center" w="fill">
      <Text ${B} size={13} weight="semibold" color="${sub}">${String(n).padStart(2, '0')}</Text>
      <Frame h={1} grow={1} bg="${line}" />
    </Frame>
    <Text ${H} size={44} weight="${weightWord(head.style)}" color="${ink}">${esc(t)}</Text>`;
  const section = (n, title, inner) => `<Frame name="${esc(title)}" flex="col" gap={32} w="fill">${label(n, title)}${inner}</Frame>`;

  const swatch = (t) => `<Frame name="${esc(t.name)}" flex="col" gap={12} w={200}>
      <Frame w={200} h={128} rounded={${cardR}} bg="var:${t.name}" stroke="${line}" strokeWidth={1} />
      <Frame flex="col" gap={4} w="fill">
        <Text ${B} size={14} weight="semibold" color="${ink}" w="fill">${esc(t.name)}</Text>
        <Text ${B} size={12} color="${sub}" w="fill">Light ${t.light.toUpperCase()}${darkModes ? `  ·  Dark ${t.dark.toUpperCase()}` : ''}</Text>
      </Frame>
    </Frame>`;
  const roleTitle = { bg: 'Backgrounds', text: 'Text', border: 'Borders', accent: 'Accents' };
  const colorRows = ['bg', 'text', 'border', 'accent'].filter((r) => tokens.some((t) => t.role === r)).map((r) => `<Frame flex="col" gap={20} w="fill">
      <Text ${B} size={15} weight="semibold" color="${sub}">${roleTitle[r]}</Text>
      <Frame flex="row" wrap={true} gap={24} rowGap={32} w="fill">${tokens.filter((t) => t.role === r).map(swatch).join('')}</Frame>
    </Frame>`).join('');

  const typeRows = types.map((t) => {
    const lh = t.lineHeight.unit === 'PIXELS' ? Math.round(t.lineHeight.value) : t.lineHeight.unit === 'PERCENT' ? Math.round(t.lineHeight.value) + '%' : 'auto';
    const ls = t.letterSpacing.value ? `  ·  ${Math.round(t.letterSpacing.value * 100) / 100}${t.letterSpacing.unit === 'PIXELS' ? 'px' : '%'}` : '';
    return `<Frame flex="col" gap={0} w="fill">
      <Frame h={1} w="fill" bg="${line}" />
      <Frame flex="row" gap={48} py={28} items="start" w="fill">
        <Frame flex="col" gap={6} w={300}>
          <Text ${B} size={15} weight="semibold" color="${ink}" w="fill">${esc(t.name)}</Text>
          <Text ${B} size={13} color="${sub}" w="fill">${esc(t.family)} ${esc(t.style)}  ·  ${Math.round(t.size * 10) / 10}/${lh}${ls}</Text>
        </Frame>
        <Text textStyle="${esc(t.full)}" color="${ink}" w="fill">${esc(t.sample || t.family)}</Text>
      </Frame>
    </Frame>`;
  }).join('');

  const radiusRow = rTop.length ? section(3, 'Corner radius', `<Frame flex="row" wrap={true} gap={24} rowGap={24} w="fill">${rTop.map((r) => `<Frame flex="col" gap={12} items="center">
      <Frame w={140} h={140} rounded={${Math.min(r, 70)}} bg="${cardBg}" stroke="${line}" strokeWidth={1} />
      <Text ${B} size={13} weight="semibold" color="${ink}">${r}px</Text>
    </Frame>`).join('')}</Frame>`) : '';
  const shadowRow = shadows.length ? section(4, 'Elevation', `<Frame flex="row" wrap={true} gap={40} rowGap={40} w="fill" p={8}>${shadows.map((s, i) => `<Frame flex="col" gap={14}>
      <Frame name="Shadow ${i + 1}" w={240} h={150} rounded={${cardR}} bg="${cardBg}" />
      <Text ${B} size={13} weight="semibold" color="${ink}">${esc(prefix)}/Shadow ${i + 1}</Text>
    </Frame>`).join('')}</Frame>`) : '';
  const gradRow = grads.length ? section(5, 'Gradients', `<Frame flex="row" wrap={true} gap={24} w="fill">${grads.map((_, i) => `<Frame name="Gradient ${i + 1}" w={260} h={150} rounded={${cardR}} />`).join('')}</Frame>`) : '';
  const slot = (title, key) => (picks[key] && picks[key].length ? `<Frame flex="col" gap={20} w="fill">
      <Text ${B} size={15} weight="semibold" color="${sub}">${title}</Text>
      <Frame name="Slot ${key}" flex="row" wrap={true} gap={24} rowGap={24} items="center" w="fill" />
    </Frame>` : '');
  const comps = ['buttons', 'tags', 'cards', 'icons'].some((k) => picks[k] && picks[k].length)
    ? section(6, 'Components', [slot('Buttons', 'buttons'), slot('Tags', 'tags'), slot('Cards', 'cards'), slot('Icons', 'icons')].join('')) : '';

  return `<Frame name="Styleguide · ${esc(prefix)}" w={1440} flex="col" gap={120} px={96} pt={96} pb={128} bg="${v('bg/page', '#ffffff')}">
    <Frame flex="col" gap={20} w="fill">
      <Text ${B} size={14} weight="semibold" color="${sub}">Styleguide</Text>
      <Text ${H} size={72} weight="${weightWord(head.style)}" color="${ink}" w="fill">${esc(prefix)}</Text>
      <Text ${B} size={18} color="${sub}" w="fill">${tokens.length} colors, ${types.length} text styles, ${rTop.length} radii and ${shadows.length} shadows from "${esc(source)}"${darkModes ? ' with Light and Dark mode' : ''}</Text>
    </Frame>
    ${section(1, 'Colors', colorRows)}
    ${section(2, 'Typography', `<Frame flex="col" gap={0} w="fill">${typeRows}</Frame>`)}
    ${radiusRow}${shadowRow}${gradRow}${comps}
  </Frame>`;
}

// ---------- 6. fill the slots (clones, shadow styles, gradients) ----------

export const FILL_JS = `
const DATA = __DATA__;
const sg = await figma.getNodeByIdAsync(DATA.id);
const src = await figma.getNodeByIdAsync(DATA.sourceId);
// right next to the source, or right of everything when that spot is taken
sg.x = src.x + src.width + 200; sg.y = src.y;
const hits = (n) => n !== sg && n !== src && n.x < sg.x + sg.width && n.x + n.width > sg.x && n.y < sg.y + sg.height && n.y + n.height > sg.y;
if (figma.currentPage.children.some(hits)) { let r = -Infinity; for (const n of figma.currentPage.children) if (n !== sg) r = Math.max(r, n.x + n.width); sg.x = r + 200; }
const find = (name) => sg.findOne((n) => n.name === name);
for (const [key, ids] of Object.entries(DATA.picks)) {
  const slot = find('Slot ' + key);
  if (!slot) continue;
  for (const id of ids) {
    const n = await figma.getNodeByIdAsync(id);
    if (!n) continue;
    const c = n.clone();
    slot.appendChild(c);
    if (key === 'icons') { const s = 32 / Math.max(c.width, c.height); if (s < 1.6) c.rescale(Math.max(1, s)); }
  }
}
for (let i = 0; i < DATA.effectStyles.length; i++) { const n = find('Shadow ' + (i + 1)); if (n) await n.setEffectStyleIdAsync(DATA.effectStyles[i]); }
for (let i = 0; i < DATA.grads.length; i++) {
  const n = find('Gradient ' + (i + 1)); const g = await figma.getNodeByIdAsync(DATA.grads[i]);
  if (n && g) n.fills = g.fills.filter((f) => f.type.startsWith('GRADIENT'));
}
figma.viewport.scrollAndZoomIntoView([src, sg]);
return { id: sg.id, x: sg.x, w: sg.width, h: sg.height };
`;

// ---------- 7. dark copy ----------

// Copies a frame and switches the copy to Dark: through the variable mode
// where colors are bound, by direct mapping where they are not (gradients,
// colors that got no token). Full-bleed background images are dimmed.
export const DARK_JS = `
const DATA = __DATA__;
const src = await figma.getNodeByIdAsync(DATA.id);
const rgb = (h) => ({ r: parseInt(h.slice(1, 3), 16) / 255, g: parseInt(h.slice(3, 5), 16) / 255, b: parseInt(h.slice(5, 7), 16) / 255 });
const hex = (c) => '#' + [c.r, c.g, c.b].map((x) => Math.round(x * 255).toString(16).padStart(2, '0')).join('');
const map = (c, use) => { const d = DATA.darkMap[use][hex(c)] || DATA.darkMap.fill[hex(c)] || DATA.darkMap.text[hex(c)]; return d ? Object.assign(rgb(d), c.a !== undefined ? { a: c.a } : {}) : c; };
let right = -Infinity;
for (const n of figma.currentPage.children) right = Math.max(right, n.x + n.width);
const copy = src.clone();
copy.name = src.name + ' · Dark';
copy.x = right + 200; copy.y = src.y;
if (DATA.collectionId && DATA.darkModeId) {
  const coll = await figma.variables.getVariableCollectionByIdAsync(DATA.collectionId);
  if (coll) copy.setExplicitVariableModeForCollection(coll, DATA.darkModeId);
}
const area = copy.width * copy.height;
const stats = { mapped: 0, gradients: 0, dimmed: 0 };
const darkPaints = (paints, use) => {
  let changed = false;
  const out = paints.map((p) => {
    if (p.type === 'SOLID' && !(p.boundVariables && p.boundVariables.color)) { changed = true; stats.mapped++; return Object.assign({}, p, { color: map(p.color, use) }); }
    if (p.type && p.type.startsWith('GRADIENT')) { changed = true; stats.gradients++; return Object.assign({}, p, { gradientStops: p.gradientStops.map((s) => Object.assign({}, s, { color: map(s.color, 'fill') })) }); }
    return p;
  });
  return changed ? out : null;
};
async function walk(n) {
  try {
    if (n.type === 'TEXT') {
      await Promise.all(n.getRangeAllFontNames(0, n.characters.length).map((f) => figma.loadFontAsync(f)));
      for (const s of n.getStyledTextSegments(['fills'])) { const f = darkPaints(s.fills, 'text'); if (f) n.setRangeFills(s.start, s.end, f); }
    } else if (Array.isArray(n.fills) && n.fills.length) {
      if (n.fills.some((f) => f.type === 'IMAGE') && /^Background/.test(n.name) && (n.width * n.height > area * 0.2 || (n.width >= copy.width * 0.9 && n.height >= 600))) {
        n.opacity = 0.18; n.blendMode = 'SCREEN'; stats.dimmed++;
      } else { const f = darkPaints(n.fills, /VECTOR|BOOLEAN_OPERATION|STAR|POLYGON|LINE/.test(n.type) ? 'text' : 'fill'); if (f) n.fills = f; }
    }
    if (Array.isArray(n.strokes) && n.strokes.length) { const s = darkPaints(n.strokes, /FRAME|RECTANGLE|ELLIPSE|COMPONENT|INSTANCE/.test(n.type) ? 'stroke' : 'text'); if (s) n.strokes = s; }
    // a light shadow turns into a white glow on dark: make it a dark shadow
    if (n.effects && n.effects.some((e) => (e.type === 'DROP_SHADOW' || e.type === 'INNER_SHADOW') && (e.color.r + e.color.g + e.color.b) / 3 > 0.5)) {
      n.effects = n.effects.map((e) => (e.type === 'DROP_SHADOW' || e.type === 'INNER_SHADOW') && (e.color.r + e.color.g + e.color.b) / 3 > 0.5
        ? Object.assign({}, e, { color: { r: 0, g: 0, b: 0, a: Math.min(0.6, e.color.a * 1.5) } }) : e);
      stats.shadows = (stats.shadows || 0) + 1;
    }
  } catch (e) {}
  if ('children' in n) for (const c of n.children) await walk(c);
}
await walk(copy);
return { id: copy.id, name: copy.name, viaMode: !!(DATA.collectionId && DATA.darkModeId), ...stats };
`;

// The collection a frame's colors are bound to, if it has a Dark mode.
export const FIND_MODE_JS = `
const DATA = __DATA__;
const root = await figma.getNodeByIdAsync(DATA.id);
let varId = null;
const scan = (n, depth) => {
  if (varId || depth > 4) return;
  for (const p of (Array.isArray(n.fills) ? n.fills : [])) if (p.boundVariables && p.boundVariables.color) { varId = p.boundVariables.color.id; return; }
  if ('children' in n) for (const c of n.children) scan(c, depth + 1);
};
scan(root, 0);
if (!varId) return null;
const v = await figma.variables.getVariableByIdAsync(varId);
const coll = v && await figma.variables.getVariableCollectionByIdAsync(v.variableCollectionId);
const dark = coll && coll.modes.find((m) => /dark/i.test(m.name));
return dark ? { collectionId: coll.id, darkModeId: dark.modeId } : null;
`;

// Frame by id, by name (substring), or the selection / biggest frame on the page.
export const RESOLVE_JS = `
const DATA = __DATA__;
const top = figma.currentPage.children.filter((n) => n.type === 'FRAME' || n.type === 'COMPONENT' || n.type === 'SECTION');
let n = null;
if (DATA.arg && /^\\d+:\\d+$/.test(DATA.arg)) n = await figma.getNodeByIdAsync(DATA.arg);
else if (DATA.arg) {
  const q = DATA.arg.toLowerCase();
  n = top.find((x) => x.name.toLowerCase() === q) || top.find((x) => x.name.toLowerCase().includes(q));
} else {
  let s = figma.currentPage.selection[0];
  while (s && s.parent && s.parent.type !== 'PAGE') s = s.parent;
  n = s || top.sort((a, b) => b.width * b.height - a.width * a.height)[0];
}
return n ? { id: n.id, name: n.name } : null;
`;

// Set the Dark values of existing variables (once the site's own dark theme is read).
export const UPDATE_DARK_JS = `
const DATA = __DATA__;
const rgb = (h) => ({ r: parseInt(h.slice(1, 3), 16) / 255, g: parseInt(h.slice(3, 5), 16) / 255, b: parseInt(h.slice(5, 7), 16) / 255 });
for (const t of DATA.tokens) { const v = await figma.variables.getVariableByIdAsync(DATA.vars[t.name]); if (v) v.setValueForMode(DATA.darkModeId, rgb(t.dark)); }
return true;
`;

// A collection and style prefix of its own for every frame. Two frames with
// the same name (a page and its dark rebuild) used to share one collection,
// and the second run overwrote the Light values of the first: the light page
// showed white text. The collection remembers its frame.
export const PREFIX_JS = `
const DATA = __DATA__;
const colls = await figma.variables.getLocalVariableCollectionsAsync();
const ownerOf = async (c) => { const id = c.getSharedPluginData('figma_cli', 'frame'); return id && await figma.getNodeByIdAsync(id) ? id : null; };
for (let i = 1; i < 50; i++) {
  const prefix = i === 1 ? DATA.prefix : DATA.prefix + ' ' + i;
  const c = colls.find((x) => x.name === prefix + ' Colors');
  if (!c) return prefix;
  const owner = await ownerOf(c);
  if (!owner || owner === DATA.frameId) return prefix;
}
return DATA.prefix + ' ' + Date.now();
`;
