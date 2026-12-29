/**
 * Parser for the render JSX dialect.
 *
 * A scanner instead of a set of regular expressions: quoted values may contain
 * ">" or "/", comments are not rendered, and anything it cannot read is an
 * error with a line number instead of an element that silently goes missing.
 *
 * Deliberately more lenient than real JSX, because callers write x=48 and
 * bg=#fff, and "a < b" inside <Text>.
 */

/** Tag name -> node type used by the code generator. */
export const TAG_TYPES = {
  Frame: 'frame',
  Slot: 'slot',
  Text: 'text',
  Rect: 'rect',
  Rectangle: 'rect',
  Line: 'line',
  Ellipse: 'ellipse',
  Circle: 'ellipse',
  Image: 'image',
  Icon: 'icon',
  Instance: 'instance',
};

const CONTAINERS = new Set(['Frame', 'Slot']);
const INLINE_TAGS = new Set(['b', 'strong', 'em', 'i', 'u', 'span']);

const NAME = /[A-Za-z_][\w:.-]*/y;
const BARE_VALUE = /[^\s"'{}<>/]+/y;
const SPACE = /\s*/y;

function matchAt(re, src, i) {
  re.lastIndex = i;
  const m = re.exec(src);
  return m ? m[0] : '';
}

function fail(src, i, message) {
  const line = src.slice(0, i).split('\n').length;
  throw new Error(`Invalid JSX (line ${line}): ${message}`);
}

function snippetAt(src, i) {
  const s = src.slice(i, i + 120).split('\n')[0];
  return s.length >= 120 ? s + '…' : s;
}

const skipSpace = (src, i) => i + matchAt(SPACE, src, i).length;

/** Index after a comment starting at i, or i when there is none. */
function skipComment(src, i) {
  for (const [open, close] of [['{/*', '*/}'], ['<!--', '-->']]) {
    if (!src.startsWith(open, i)) continue;
    const end = src.indexOf(close, i + open.length);
    if (end === -1) fail(src, i, 'comment is never closed');
    return end + close.length;
  }
  return i;
}

/** A braced expression that is only a string literal, unquoted; else null. */
function stringLiteral(expr) {
  const q = expr[0];
  if (expr.length < 2 || !'"\'`'.includes(q) || expr[expr.length - 1] !== q) return null;
  const inner = expr.slice(1, -1);
  if (inner.includes(q) || (q === '`' && inner.includes('${'))) return null;
  return inner;
}

/** Read {...} starting at i. Returns { value, end }. */
function readBraced(src, i) {
  let depth = 0;
  for (let k = i; k < src.length; k++) {
    const ch = src[k];
    if (ch === '"' || ch === "'" || ch === '`') {
      const close = src.indexOf(ch, k + 1);
      if (close === -1) break;
      k = close;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}' && --depth === 0) {
      const raw = src.slice(i + 1, k).trim();
      return { value: stringLiteral(raw) ?? raw, end: k + 1 };
    }
  }
  return fail(src, i, `"{" is never closed: ${snippetAt(src, i)}`);
}

/**
 * Read attributes from i up to ">", "/>" or the end of the source.
 * Every value is a string; an attribute without a value is "true".
 */
function readAttributes(src, i) {
  const props = {};
  for (;;) {
    i = skipSpace(src, i);
    const afterComment = skipComment(src, i);
    if (afterComment !== i) { i = afterComment; continue; }
    if (i >= src.length || src[i] === '>' || src.startsWith('/>', i)) return { props, end: i };

    const name = matchAt(NAME, src, i);
    if (!name) fail(src, i, `cannot read attributes at: ${snippetAt(src, i)}`);
    i += name.length;
    const eq = skipSpace(src, i);
    if (src[eq] !== '=') { props[name] = 'true'; continue; }

    i = skipSpace(src, eq + 1);
    const ch = src[i];
    if (ch === '"' || ch === "'") {
      const close = src.indexOf(ch, i + 1);
      if (close === -1) fail(src, i, `value of "${name}" has no closing ${ch}`);
      props[name] = src.slice(i + 1, close);
      i = close + 1;
    } else if (ch === '{') {
      const { value, end } = readBraced(src, i);
      props[name] = value;
      i = end;
    } else {
      const value = matchAt(BARE_VALUE, src, i);
      if (!value) fail(src, i, `"${name}" has no value`);
      props[name] = value;
      i += value.length;
    }
  }
}

/** Parse a bare attribute string: 'name="Card" w={320} x=4'. */
export function parseAttributes(str) {
  const { props, end } = readAttributes(str, 0);
  if (end < str.length && str.slice(end).trim() !== '/') {
    fail(str, end, `cannot read attributes at: ${snippetAt(str, end)}`);
  }
  return props;
}

/**
 * Content of a <Text>: raw up to the matching </Text>, so "a < b" stays text.
 * Comments go, and {"literal"} becomes its value.
 */
function readText(src, start, tagStart) {
  let depth = 1;
  let out = '';
  let i = start;
  while (i < src.length) {
    const next = skipComment(src, i);
    if (next !== i) { i = next; continue; }
    if (src.startsWith('</Text>', i)) {
      if (--depth === 0) return { text: out, end: i + 7 };
    } else if (/^<Text[\s>]/.test(src.slice(i, i + 6))) {
      const { end } = readAttributes(src, i + 5);
      if (src[end] === '>') depth++;
      out += src.slice(i, end);
      i = end;
      continue;
    } else if (src[i] === '{') {
      const m = /^\{\s*("[^"]*"|'[^']*'|`[^`]*`)\s*\}/.exec(src.slice(i));
      const literal = m && stringLiteral(m[1]);
      if (typeof literal === 'string') {
        // Escaped, so the inline-tag pass does not read the value as markup.
        out += literal.replace(/&/g, '&amp;').replace(/</g, '&lt;');
        i += m[0].length;
        continue;
      }
    }
    out += src[i++];
  }
  return fail(src, tagStart, `<Text> is never closed: ${snippetAt(src, tagStart)}`);
}

function unknownTag(src, i, tag) {
  if (INLINE_TAGS.has(tag)) fail(src, i, `<${tag}> only works inside <Text>`);
  fail(src, i, `unknown element <${tag}>. Supported: ${Object.keys(TAG_TYPES).join(', ')}. ` +
    `For an existing component use <Instance component="${tag}" />`);
}

function readElement(src, start) {
  const tag = matchAt(NAME, src, start + 1);
  if (!tag) fail(src, start, `cannot read element at: ${snippetAt(src, start)}`);
  if (!Object.hasOwn(TAG_TYPES, tag)) unknownTag(src, start, tag);

  const { props, end: attrsEnd } = readAttributes(src, start + 1 + tag.length);
  const node = { tag, type: TAG_TYPES[tag], props, start, children: [] };
  if (attrsEnd >= src.length) fail(src, start, `<${tag}> tag is never closed: ${snippetAt(src, start)}`);

  if (src[attrsEnd] === '/') {
    if (tag === 'Text') node.text = '';
    node.end = attrsEnd + 2;
  } else if (tag === 'Text') {
    const { text, end } = readText(src, attrsEnd + 1, start);
    node.text = text;
    node.end = end;
  } else if (CONTAINERS.has(tag)) {
    const { nodes, end } = readNodes(src, attrsEnd + 1, tag, start);
    node.children = nodes;
    node.end = end;
  } else {
    const close = skipSpace(src, attrsEnd + 1);
    if (!src.startsWith(`</${tag}>`, close)) {
      fail(src, start, `Could not parse <${tag}> tag: ${snippetAt(src, start)}\n` +
        `<${tag}> has no children, close it with "/>", e.g. <${tag} name="…" />`);
    }
    node.end = close + tag.length + 3;
  }
  return node;
}

function readNodes(src, i, parent, parentStart) {
  const nodes = [];
  for (;;) {
    i = skipSpace(src, i);
    const afterComment = skipComment(src, i);
    if (afterComment !== i) { i = afterComment; continue; }
    if (i >= src.length) {
      if (parent) fail(src, parentStart, `<${parent}> is never closed: ${snippetAt(src, parentStart)}`);
      return { nodes, end: i };
    }
    if (src.startsWith('</', i)) {
      const tag = matchAt(NAME, src, i + 2);
      const gt = skipSpace(src, i + 2 + tag.length);
      if (!parent || tag !== parent || src[gt] !== '>') {
        fail(src, i, parent ? `expected </${parent}> but found ${snippetAt(src, i)}` : `closing tag without an opening one: ${snippetAt(src, i)}`);
      }
      return { nodes, end: gt + 1 };
    }
    if (src[i] === '<') {
      const node = readElement(src, i);
      nodes.push(node);
      i = node.end;
      continue;
    }
    const where = parent ? `directly inside <${parent}>` : 'outside an element';
    fail(src, i, src[i] === '{'
      ? `expressions are not supported ${where}: ${snippetAt(src, i)}`
      : `text ${where}: "${src.slice(i).split(/[<\n]/)[0].trim().slice(0, 60)}". Wrap it in <Text>…</Text>`);
  }
}

/**
 * Parse JSX source into [{ tag, type, props, children, text?, start, end }].
 * start/end are offsets, so src.slice(start, end) is the element's own source.
 */
export function parseJsxSource(src) {
  return readNodes(String(src), 0, null, 0).nodes;
}

/** Visit every node of a parsed tree, parents first. */
export function walkJsx(nodes, visit) {
  for (const n of nodes) {
    visit(n);
    walkJsx(n.children, visit);
  }
}
