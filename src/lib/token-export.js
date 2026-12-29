/**
 * Variables -> CSS, Tailwind and DTCG.
 *
 * COLLECT_VARIABLES runs inside Figma and returns plain data; everything else
 * is pure, so the output is testable without Figma.
 */

/** Local variables plus every library variable they point at. */
export const COLLECT_VARIABLES = `(async () => {
  const collections = {};
  const variables = {};
  const add = async (v, local) => {
    if (variables[v.id]) return;
    variables[v.id] = { id: v.id, name: v.name, type: v.resolvedType, description: v.description || '',
      scopes: v.scopes || [], collection: v.variableCollectionId, values: v.valuesByMode, local };
    if (!collections[v.variableCollectionId]) {
      const c = await figma.variables.getVariableCollectionByIdAsync(v.variableCollectionId);
      if (c) collections[c.id] = { id: c.id, name: c.name, defaultMode: c.defaultModeId, modes: c.modes };
    }
    for (const value of Object.values(v.valuesByMode)) {
      if (!value || value.type !== 'VARIABLE_ALIAS' || variables[value.id]) continue;
      const target = await figma.variables.getVariableByIdAsync(value.id);
      if (target) await add(target, false);
    }
  };
  const local = await figma.variables.getLocalVariablesAsync();
  for (const v of local) await add(v, true);
  for (const v of local) variables[v.id].local = true;
  return { collections, variables, order: local.map(v => v.id) };
})()`;

const isAlias = (value) => value?.type === 'VARIABLE_ALIAS';
const hex2 = (n) => Math.round(n * 255).toString(16).padStart(2, '0');

export function colorToHex({ r, g, b, a = 1 }) {
  return '#' + hex2(r) + hex2(g) + hex2(b) + (a < 1 ? hex2(a) : '');
}

const slug = (name) => name.trim().replace(/[^\p{L}\p{N}_-]+/gu, '-');

const UNITLESS_SCOPES = new Set(['FONT_WEIGHT', 'OPACITY']);
const isUnitless = (v) => v.scopes.length > 0 && v.scopes.every((s) => UNITLESS_SCOPES.has(s));

const defaultMode = (data, v) => data.collections[v.collection]?.defaultMode ?? Object.keys(v.values)[0];

/** Follow aliases to a literal value; null when the target is gone or circular. */
function resolveValue(data, value) {
  const seen = new Set();
  while (isAlias(value)) {
    const target = data.variables[value.id];
    if (!target || seen.has(value.id)) return null;
    seen.add(value.id);
    value = target.values[defaultMode(data, target)];
  }
  return value ?? null;
}

function cssLiteral(v, value) {
  if (v.type === 'COLOR') return colorToHex(value);
  if (v.type === 'FLOAT') return isUnitless(v) ? String(value) : value + 'px';
  return String(value);
}

/**
 * Custom property name per variable. Two collections often share a name
 * ("primary" -> primitives "primary"); those get the collection as a prefix,
 * otherwise one would overwrite the other or reference itself.
 */
function cssNames(data) {
  const count = {};
  for (const id of data.order) {
    const n = slug(data.variables[id].name);
    count[n] = (count[n] || 0) + 1;
  }
  return Object.fromEntries(data.order.map((id) => {
    const v = data.variables[id];
    const n = slug(v.name);
    return [id, count[n] > 1 ? `${slug(data.collections[v.collection]?.name || '')}-${n}` : n];
  }));
}

/** The default mode goes to :root, every other mode to its own selector. */
export function toCss(data) {
  const names = cssNames(data);
  const blocks = new Map([[':root', []]]);
  for (const id of data.order) {
    const v = data.variables[id];
    const base = defaultMode(data, v);
    const modes = data.collections[v.collection]?.modes || [{ modeId: base, name: '' }];
    for (const { modeId, name } of modes) {
      const value = v.values[modeId];
      const mode = slug(name).toLowerCase();
      const selector = modeId === base ? ':root'
        : mode === 'dark' ? '.dark, [data-theme="dark"]' : `[data-theme="${mode}"]`;
      let css;
      if (isAlias(value) && names[value.id]) {
        css = `var(--${names[value.id]})`;
      } else {
        const literal = resolveValue(data, value);
        if (literal === null) continue;
        css = cssLiteral(v, literal);
      }
      if (!blocks.has(selector)) blocks.set(selector, []);
      blocks.get(selector).push(`  --${names[id]}: ${css};`);
    }
  }
  return [...blocks].map(([selector, lines]) => `${selector} {\n${lines.join('\n')}\n}`).join('\n\n');
}

/** Color variables of the default mode as a Tailwind theme extension. */
export function toTailwind(data) {
  const colors = {};
  for (const id of data.order) {
    const v = data.variables[id];
    if (v.type !== 'COLOR') continue;
    const value = resolveValue(data, v.values[defaultMode(data, v)]);
    if (value === null) continue;
    const parts = v.name.split('/');
    if (parts.length === 2 && typeof colors[parts[0]] !== 'string') {
      (colors[parts[0]] ||= {})[parts[1]] = colorToHex(value);
    } else {
      colors[v.name.replace(/\//g, '-')] = colorToHex(value);
    }
  }
  return JSON.stringify({ theme: { extend: { colors } } }, null, 2);
}

const DTCG_TYPES = { COLOR: 'color', FLOAT: 'dimension', BOOLEAN: 'boolean', STRING: 'string' };

/** W3C Design Tokens. Values of the other modes go to $extensions. */
export function toDtcg(data) {
  const tree = {};
  const local = new Set(data.order);
  const tokenValue = (v, value) => {
    if (isAlias(value) && local.has(value.id)) return `{${data.variables[value.id].name.replace(/\//g, '.')}}`;
    const literal = resolveValue(data, value);
    if (literal === null) return null;
    if (v.type === 'COLOR') return colorToHex(literal);
    if (v.type === 'FLOAT') return literal + 'px';
    return literal;
  };
  for (const id of data.order) {
    const v = data.variables[id];
    const base = defaultMode(data, v);
    const token = { $type: DTCG_TYPES[v.type] || 'string', $value: tokenValue(v, v.values[base]) };
    if (v.description) token.$description = v.description;
    const others = (data.collections[v.collection]?.modes || []).filter((m) => m.modeId !== base);
    if (others.length) {
      token.$extensions = { 'com.figma': { modes: Object.fromEntries(others.map((m) => [m.name, tokenValue(v, v.values[m.modeId])])) } };
    }
    const path = v.name.split('/');
    let node = tree;
    for (const part of path.slice(0, -1)) {
      if (!node[part] || node[part].$value !== undefined) node[part] = {};
      node = node[part];
    }
    node[path.at(-1)] = token;
  }
  return JSON.stringify(tree, null, 2);
}
