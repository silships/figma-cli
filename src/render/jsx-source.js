// JSX source -> item tree: roots, props, text runs, prop validation.
import { parseAttributes, parseJsxSource, walkJsx } from '../lib/jsx-parse.js';

// Temporary wrapper for a root <Instance>: rendered like a frame, then the
// instance takes its place on the canvas and the wrapper is removed.
const UNWRAP_NAME = '__figma_cli_unwrap__';
export const UNWRAP_ROOT = (v) => `(() => {
          if (${v}.name !== ${JSON.stringify(UNWRAP_NAME)} || ${v}.children.length !== 1) return ${v};
          const k = ${v}.children[0], par = ${v}.parent;
          par.insertChild(par.children.indexOf(${v}), k);
          k.x = ${v}.x; k.y = ${v}.y; ${v}.remove();
          return k;
        })()`;

/** <Line> is a thin rectangle: horizontal unless only a height is given. */
function lineToRect({ stroke, color, strokeWidth, bg, fill, width, height, w = width, h = height, ...rest }) {
  const thickness = strokeWidth ?? '1';
  const vertical = w === undefined && h !== undefined;
  return {
    name: 'Line',
    ...rest,
    _type: 'rect',
    w: vertical ? thickness : w,
    h: vertical ? h : thickness,
    bg: stroke ?? color ?? bg ?? fill,
  };
}

export class JsxSource {
  /**
   * A lone <Rectangle ... /> or <Rect ... /> is a common first attempt at "a
   * box with an image". A Frame does everything a rectangle does, so accept it
   * as the root instead of failing with "must start with <Frame>".
   */
  normalizeRoot(jsx) {
    const t = String(jsx).trim();
    const m = t.match(/^<(Rectangle|Rect)\b([\s\S]*?)\/>$/);
    if (m) return `<Frame${m[2]}></Frame>`;
    // A lone <Instance .../> ("place three cards side by side") is built inside
    // a temporary hugging frame that is dissolved again, see UNWRAP_ROOT.
    // The same goes for a lone <Ellipse/> ("three yellow circles"), <Icon/>,
    // <Line/> or <Text>…</Text>: they used to fail with "must start with <Frame>".
    if (/^<(Instance|Ellipse|Circle|Icon|Image|Line)\b[^]*\/>$/.test(t) || /^<Text\b[^]*<\/Text>$/.test(t)) {
      return `<Frame name="${UNWRAP_NAME}" flex="row" hug="both">${t}</Frame>`;
    }
    return jsx;
  }

  parseProps(propsStr) {
    return parseAttributes(propsStr);
  }

  /**
   * Parse the children of a frame into the item tree the generator walks.
   * Throws on anything it cannot render, so nothing goes missing silently.
   */
  parseChildren(childrenStr) {
    return this.toItems(parseJsxSource(childrenStr));
  }

  /** Parse one root element. Returns { props, children }. */
  parseRoot(jsx) {
    const nodes = parseJsxSource(this.normalizeRoot(jsx));
    if (nodes[0]?.tag !== 'Frame') throw new Error('Invalid JSX: must start with <Frame>');
    if (nodes.length > 1) {
      throw new Error(`Invalid JSX: ${nodes.length} root elements, expected one <Frame>. Use render-batch for several.`);
    }
    return { props: nodes[0].props, children: this.toItems(nodes[0].children) };
  }

  toItems(nodes) {
    return nodes.map(({ type, props, children, text }) => {
      if (type === 'line') return lineToRect(props);
      const item = { ...props, _type: type };
      if (type === 'frame' || type === 'slot') item._children = this.toItems(children);
      if (type === 'text') {
        const parsed = this.parseTextRuns(text);
        item.content = parsed.text;
        item._runs = parsed.runs;
      }
      return item;
    });
  }

  /**
   * Tokenize the inner content of a <Text> into styled runs.
   * Recognizes inline tags: <b>/<strong>, <em>/<i>, <u>, and <span ...>.
   * Plain text between tags inherits the base <Text> style (empty style {}).
   * Returns { text, runs } with half-open UTF-16 offsets into text.
   */
  parseTextRuns(inner) {
    inner = String(inner == null ? '' : inner).replace(/^\s+|\s+$/g, '');
    const runs = [];
    let text = '';
    const collapse = (s) => s.replace(/\s+/g, ' ');
    const stack = [];
    const curStyle = () => Object.assign({}, ...stack);
    const pushPlain = (raw) => {
      if (!raw) return;
      const decoded = this.decodeEntities(collapse(raw));
      if (!decoded) return;
      const start = text.length;
      text += decoded;
      runs.push({ start, end: text.length, style: curStyle() });
    };
    const tagRe = /<(\/?)(b|strong|em|i|u|span|Text)((?:\s+(?:"[^"]*"|'[^']*'|[^>"'])*)?)>/gi;
    let last = 0, m;
    while ((m = tagRe.exec(inner)) !== null) {
      pushPlain(inner.slice(last, m.index));
      last = m.index + m[0].length;
      const closing = m[1] === '/';
      const tag = m[2].toLowerCase();
      if (closing) { if (stack.length) stack.pop(); continue; }
      let style;
      if (tag === 'b' || tag === 'strong') style = { weight: 'bold' };
      else if (tag === 'em' || tag === 'i') style = { italic: true };
      else if (tag === 'u') style = { underline: true };
      else {
        const p = this.parseProps((m[3] || '').trim());
        style = {};
        if (p.weight !== undefined) style.weight = p.weight;
        if (p.italic !== undefined) style.italic = p.italic;
        if (p.color !== undefined) style.color = p.color;
        if (p.size !== undefined) style.size = Number(p.size);
        if (p.letterSpacing !== undefined) style.letterSpacing = p.letterSpacing;
      }
      stack.push(style);
    }
    pushPlain(inner.slice(last));
    // Trim outer whitespace off the assembled text (padding can live inside a
    // boundary tag, e.g. "<span> alert </span>"), re-mapping run offsets and
    // dropping runs that fall entirely in the trimmed region.
    const lead = (text.match(/^\s+/) || [''])[0].length;
    const trail = (text.match(/\s+$/) || [''])[0].length;
    if (lead || trail) {
      const newLen = text.length - trail;
      text = text.slice(lead, newLen);
      const remapped = [];
      for (const r of runs) {
        const s = Math.max(r.start, lead) - lead;
        const e = Math.min(r.end, newLen) - lead;
        if (e > s) remapped.push({ start: s, end: e, style: r.style });
      }
      runs.length = 0;
      runs.push(...remapped);
    }
    if (runs.length === 0) runs.push({ start: 0, end: 0, style: {} });
    return { text, runs };
  }

  /**
   * Decode a curated set of HTML entities (numeric + named) in text content.
   * Hand-rolled (no dependency). Unknown entities are left verbatim.
   */
  decodeEntities(str) {
    if (typeof str !== 'string' || str.indexOf('&') === -1) return str;
    const named = {
      amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
      copy: '©', reg: '®', trade: '™', hellip: '…',
      mdash: '—', ndash: '–', times: '×', divide: '÷',
      rarr: '→', larr: '←', uarr: '↑', darr: '↓',
      rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”',
      bull: '•', middot: '·', deg: '°', plusmn: '±',
      ne: '≠', le: '≤', ge: '≥', approx: '≈',
    };
    return str.replace(/&(#[0-9]+|#x[0-9a-f]+|[a-z]+);/gi, (m, body) => {
      if (body[0] === '#') {
        const cp = (body[1] === 'x' || body[1] === 'X')
          ? parseInt(body.slice(2), 16)
          : parseInt(body.slice(1), 10);
        if (Number.isFinite(cp) && cp >= 0 && cp <= 0x10FFFF) {
          try { return String.fromCodePoint(cp); } catch (e) { return m; }
        }
        return m;
      }
      const key = body.toLowerCase();
      return Object.prototype.hasOwnProperty.call(named, key) ? named[key] : m;
    });
  }

  /**
   * Validate JSX prop names against the known vocabulary and return warnings
   * for unknown ones, with a suggestion where possible. Pure function, no
   * Figma connection needed — callers print the warnings before rendering.
   * Returns [{ tag, prop, suggestion|null }].
   */
  validateJsxProps(jsx) {
    const layout = ['name', 'flex', 'gap', 'rowGap', 'wrapGap', 'counterAxisSpacing', 'wrap',
      'p', 'px', 'py', 'pt', 'pr', 'pb', 'pl', 'padding',
      'justify', 'items', 'align', 'grow', 'stretch', 'hug',
      'w', 'h', 'width', 'height', 'minW', 'maxW', 'minH', 'maxH',
      'position', 'x', 'y', 'top', 'right', 'bottom', 'left', 'centerOffsetX', 'centerOffsetY'];
    const paint = ['effectStyle', 'bg', 'fill', 'stroke', 'strokeWidth', 'strokeAlign', 'opacity', 'blendMode',
      'image', 'imageScale', 'visible', 'locked', 'clip', 'overflow', 'rotate'];
    const corners = ['rounded', 'radius', 'roundedTL', 'roundedTR', 'roundedBL', 'roundedBR', 'cornerSmoothing'];
    const effects = ['shadow', 'innerShadow', 'blur', 'bgBlur',
      'noise', 'noiseDensity', 'noiseSize', 'noiseColor', 'noiseColor2', 'noiseOpacity',
      'texture', 'textureSize', 'textureRadius', 'textureClip',
      'progressiveBlur', 'progressiveBlurDir', 'progressiveBlurStart',
      'glass', 'glassRefraction', 'glassDepth', 'glassRadius', 'glassDispersion', 'glassLight', 'glassLightAngle'];

    const known = {
      Frame: [...layout, ...paint, ...corners, ...effects],
      Text: ['name', 'textStyle', 'decoration', 'textDecoration', 'rotate', 'size', 'weight', 'color', 'font', 'italic', 'align', 'w', 'h', 'width', 'height',
        'grow', 'opacity', 'x', 'y', 'position', 'lineHeight', 'letterSpacing', 'truncate', 'maxLines'],
      Icon: ['name', 'size', 's', 'color', 'c', 'x', 'y', 'position'],
      Rect: ['name', 'image', 'imageScale', 'w', 'h', 'width', 'height', 'bg', 'fill', 'rounded', 'radius', 'opacity', 'x', 'y', 'position'],
      Rectangle: null, // alias of Rect, filled below
      Line: ['name', 'w', 'h', 'width', 'height', 'stroke', 'strokeWidth', 'color', 'bg', 'fill', 'opacity', 'x', 'y', 'position', 'rotate'],
      Ellipse: ['name', 'w', 'h', 'width', 'height', 'bg', 'fill', 'stroke', 'strokeWidth', 'strokeAlign',
        'arc', 'arcStart', 'innerRadius', 'opacity', 'x', 'y', 'position'],
      Circle: null,    // alias of Ellipse, filled below
      Image: ['name', 'src', 'image', 'fit', 'imageScale', 'w', 'h', 'width', 'height', 'bg', 'fill', 'rounded', 'radius', 'opacity', 'x', 'y', 'position'],
      Slot: ['name', 'flex', 'gap', 'p', 'px', 'py', 'padding', 'w', 'h', 'width', 'height', 'bg', 'fill'],
      Instance: ['name', 'component', 'id', 'variant', 'text', 'tint', 'w', 'h', 'width', 'height', 'x', 'y', 'position', 'opacity', 'rotate'],
    };
    known.Rectangle = known.Rect;
    known.Circle = known.Ellipse;

    // Common wrong names -> the prop that actually works
    const aliases = {
      layout: 'flex', direction: 'flex', flexDirection: 'flex',
      cornerRadius: 'rounded', borderRadius: 'rounded',
      background: 'bg', backgroundColor: 'bg',
      border: 'stroke', borderColor: 'stroke', borderWidth: 'strokeWidth',
      fontSize: 'size', fontWeight: 'weight', fontFamily: 'font', textAlign: 'align',
      spacing: 'gap', itemSpacing: 'gap',
      alignItems: 'items', justifyContent: 'justify',
      visibility: 'visible',
    };

    const levenshtein = (a, b) => {
      const m = a.length, n = b.length;
      const d = Array.from({ length: m + 1 }, (_, i) => [i, ...Array(n).fill(0)]);
      for (let j = 0; j <= n; j++) d[0][j] = j;
      for (let i = 1; i <= m; i++) {
        for (let j = 1; j <= n; j++) {
          d[i][j] = Math.min(
            d[i - 1][j] + 1, d[i][j - 1] + 1,
            d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
          );
        }
      }
      return d[m][n];
    };

    const warnings = [];
    walkJsx(parseJsxSource(jsx), ({ tag, props }) => {
      const valid = known[tag];
      for (const prop of Object.keys(props)) {
        if (valid.includes(prop)) continue;
        let suggestion = aliases[prop] || null;
        if (!suggestion) {
          // Typo detection: closest known prop within edit distance 2
          let best = null, bestDist = 3;
          for (const k of valid) {
            const dist = levenshtein(prop.toLowerCase(), k.toLowerCase());
            if (dist < bestDist) { best = k; bestDist = dist; }
          }
          suggestion = best;
        }
        warnings.push({ tag, prop, suggestion });
      }
    });
    return warnings;
  }
}
