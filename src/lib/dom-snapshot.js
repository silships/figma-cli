// Read a rendered web page into a tree that maps 1:1 onto Figma nodes.
//
// recreate-url used to send an LLM a text outline and let it rewrite the page
// as JSX. That loses everything the outline does not carry: card backgrounds,
// photos, logos, gradients, the exact type. This snapshot instead walks the
// live DOM in a headless Chrome and records, for every box, its position and
// computed paint, for every run of text its fonts and colors, every inline SVG
// as markup, and marks what Figma cannot draw natively (photos, video,
// complex backgrounds, pseudo-elements, rotated boxes) for a pixel capture.
//
// snapshotPage() runs INSIDE the page (it is stringified), so it may only use
// browser globals. Everything after it runs in Node.

/* eslint-disable no-undef */
export function snapshotPage(opts) {
  const MAX_NODES = opts.maxNodes || 15000;
  const pageW = Math.min(document.documentElement.scrollWidth, innerWidth);
  const pageH = Math.max(document.documentElement.scrollHeight, document.body.scrollHeight);
  const sx = scrollX, sy = scrollY;
  const stats = { frames: 0, texts: 0, svgs: 0, rasters: 0, skippedFixed: 0, truncated: false };
  let count = 0;
  const els = (window.__fcEls = []);
  // every element whose color the snapshot used, to read its dark color later
  const pairs = (window.__fcPair = new Map());
  const reg = (el, kind) => { const k = pairs.get(el) || {}; k[kind] = true; pairs.set(el, k); };
  const rasters = [];

  // ---- colors: any CSS color (rgb, oklch, lab, color-mix) to {r,g,b,a} 0..1
  const cx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  const ccache = {};
  const color = (c) => {
    if (!c || c === 'transparent' || c === 'none') return null;
    if (c in ccache) return ccache[c];
    let out = null;
    const m = c.match(/^rgba?\(\s*([\d.]+)[ ,]+([\d.]+)[ ,]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/);
    if (m) {
      let a = m[4] === undefined ? 1 : m[4].endsWith('%') ? parseFloat(m[4]) / 100 : +m[4];
      out = { r: +m[1] / 255, g: +m[2] / 255, b: +m[3] / 255, a };
    } else {
      cx.clearRect(0, 0, 1, 1); cx.fillStyle = '#000'; cx.fillStyle = c; cx.fillRect(0, 0, 1, 1);
      const d = cx.getImageData(0, 0, 1, 1).data;
      out = { r: d[0] / 255, g: d[1] / 255, b: d[2] / 255, a: d[3] / 255 };
    }
    if (out.a < 0.004) out = null;
    return (ccache[c] = out);
  };

  // Split "a(b, c), d" at top-level commas (or spaces).
  const splitTop = (s, sep = ',') => {
    const out = []; let depth = 0, cur = '';
    for (const ch of s) {
      if (ch === '(') depth++;
      if (ch === ')') depth--;
      if (depth === 0 && (sep === ' ' ? /\s/.test(ch) : ch === sep)) { if (cur.trim()) out.push(cur.trim()); cur = ''; continue; }
      cur += ch;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
  };

  // linear-gradient(...) → { angle (rad) or corner, stops } ; anything else → null
  const parseLinear = (layer) => {
    const m = layer.match(/^linear-gradient\((.*)\)$/s);
    if (!m) return null;
    const args = splitTop(m[1]);
    let angle = Math.PI, corner = null;
    const a0 = args[0];
    if (/^-?[\d.]+(deg|rad|turn|grad)$/.test(a0)) {
      const v = parseFloat(a0);
      angle = a0.endsWith('rad') ? v : a0.endsWith('turn') ? v * 2 * Math.PI : a0.endsWith('grad') ? v * Math.PI / 200 : v * Math.PI / 180;
      args.shift();
    } else if (/^to /.test(a0)) {
      const d = a0.slice(3).split(/\s+/).sort().join(' ');
      const sides = { top: 0, right: Math.PI / 2, bottom: Math.PI, left: Math.PI * 1.5 };
      if (sides[d] !== undefined) angle = sides[d]; else corner = d; // "right top", "bottom left", ...
      args.shift();
    }
    const stops = [];
    for (const a of args) {
      const parts = splitTop(a, ' ');
      const col = color(parts[0]) || (/^(transparent|rgba?\(.*,\s*0\))$/.test(parts[0]) ? { r: 0, g: 0, b: 0, a: 0 } : null);
      if (!col && !/^[\d.]+(%|px)$/.test(parts[0])) return null;
      if (!col) continue; // a color hint: ignore
      const pos = parts.slice(1);
      if (!pos.length) stops.push({ c: col });
      for (const p of pos) stops.push({ c: col, p: p.endsWith('%') ? { pct: parseFloat(p) / 100 } : { px: parseFloat(p) } });
    }
    if (stops.length < 2) return null;
    return { angle, corner, stops };
  };

  const px = (v) => parseFloat(v) || 0;

  const parseShadows = (s) => {
    if (!s || s === 'none') return [];
    const out = [];
    for (const one of splitTop(s)) {
      const parts = splitTop(one, ' ');
      let c = null; const nums = []; let inset = false;
      for (const p of parts) {
        if (p === 'inset') inset = true;
        else if (/^-?[\d.]+(px)?$/.test(p)) nums.push(parseFloat(p));
        else c = color(p);
      }
      if (!c) continue;
      out.push({ c, x: nums[0] || 0, y: nums[1] || 0, blur: nums[2] || 0, spread: nums[3] || 0, inset });
    }
    return out;
  };

  const radii = (cs, w, h) => {
    const one = (v, dim) => { const f = v.split(' ')[0]; return f.endsWith('%') ? parseFloat(f) / 100 * dim : px(f); };
    const lim = Math.min(w, h) / 2;
    return [cs.borderTopLeftRadius, cs.borderTopRightRadius, cs.borderBottomRightRadius, cs.borderBottomLeftRadius]
      .map((v) => Math.min(one(v, Math.min(w, h)), lim));
  };

  const pseudoPaint = (el) => {
    for (const p of ['::before', '::after']) {
      const ps = getComputedStyle(el, p);
      if (!ps.content || ps.content === 'none' || ps.content === 'normal' || ps.display === 'none') continue;
      if (color(ps.backgroundColor) || ps.backgroundImage !== 'none' || px(ps.borderTopWidth) || px(ps.borderBottomWidth) ||
          px(ps.borderLeftWidth) || px(ps.borderRightWidth) || (ps.boxShadow && ps.boxShadow !== 'none') ||
          (ps.content.replace(/^["']|["']$/g, '').trim() && ps.content !== '""')) return true;
    }
    return false;
  };

  const transformed = (cs) => {
    if (cs.rotate && cs.rotate !== 'none') return true;
    if (cs.scale && cs.scale !== 'none' && cs.scale !== '1') return true;
    const t = cs.transform;
    if (!t || t === 'none') return false;
    const m = t.match(/^matrix\(([^)]+)\)$/);
    if (!m) return true; // matrix3d, perspective
    const [a, b, c, d] = m[1].split(',').map(Number);
    return Math.abs(a - 1) > 0.01 || Math.abs(b) > 0.01 || Math.abs(c) > 0.01 || Math.abs(d - 1) > 0.01;
  };

  const rect = (el) => { const r = el.getBoundingClientRect(); return { x: r.left + sx, y: r.top + sy, w: r.width, h: r.height }; };

  const nameOf = (el) => {
    const t = el.tagName.toLowerCase();
    const label = el.getAttribute('aria-label') || el.getAttribute('alt') || '';
    if (t === 'button' || (t === 'a' && el.getAttribute('role') === 'button')) return 'Button' + (el.innerText ? ': ' + el.innerText.trim().slice(0, 30) : '');
    if (t === 'img') return 'Image' + (label ? ': ' + label.slice(0, 40) : '');
    if (el.id) return el.id;
    if (['header', 'nav', 'main', 'section', 'footer', 'article', 'aside', 'form'].includes(t)) return t;
    if (label) return label.slice(0, 40);
    const cls = typeof el.className === 'string' ? el.className.trim().split(/\s+/)[0] : '';
    return cls && cls.length < 40 && !/^[_-]|^\w{1,3}-\[/.test(cls) ? cls : t;
  };

  const blend = (cs) => {
    const b = cs.mixBlendMode;
    if (!b || b === 'normal') return null;
    return b.toUpperCase().replace(/-/g, '_');
  };

  // ---- raster jobs: things captured as pixels
  const addRaster = (el, mode, r, cs) => {
    let m = 2;
    for (const s of parseShadows(cs.boxShadow)) if (!s.inset) m = Math.max(m, Math.abs(s.x) + s.blur + Math.abs(s.spread), Math.abs(s.y) + s.blur + Math.abs(s.spread));
    if (mode === 'bg' && pseudoPaint(el)) m = Math.max(m, 160);
    if (mode === 'subtree') {
      // the capture CSS makes the whole subtree visible: keep what is hidden hidden
      for (const d of el.querySelectorAll('*')) { const dcs = getComputedStyle(d); if (dcs.visibility === 'hidden' || +dcs.opacity === 0) d.setAttribute('data-fc-hid', ''); }
    }
    const id = els.length;
    els.push(el);
    const x = Math.max(0, r.x - m), y = Math.max(0, r.y - m);
    const job = { id, mode, x, y, w: Math.min(pageW, r.x + r.w + m) - x, h: Math.min(pageH, r.y + r.h + m) - y, notext: mode === 'bg' && [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()) };
    rasters.push(job);
    stats.rasters++;
    return { k: 'raster', id, name: mode === 'bg' ? 'Background' : nameOf(el), x: job.x, y: job.y, w: job.w, h: job.h };
  };

  // ---- paint of one box
  const paintOf = (el, cs, r) => {
    const p = { fills: [], effects: [], radius: radii(cs, r.w, r.h) };
    let rasterBg = false;
    const bg = color(cs.backgroundColor);
    if (bg) { p.fills.push({ type: 'solid', c: bg }); reg(el, 'fill'); }
    if (cs.backgroundImage && cs.backgroundImage !== 'none' && cs.backgroundClip !== 'text' && cs.webkitBackgroundClip !== 'text') {
      const layers = splitTop(cs.backgroundImage);
      const g = layers.length === 1 ? parseLinear(layers[0]) : null;
      if (g) p.fills.push({ type: 'linear', ...g }); else rasterBg = true;
    }
    const sides = ['Top', 'Right', 'Bottom', 'Left'].map((s) => ({
      w: cs['border' + s + 'Style'] === 'none' || cs['border' + s + 'Style'] === 'hidden' ? 0 : px(cs['border' + s + 'Width']),
      c: color(cs['border' + s + 'Color']), style: cs['border' + s + 'Style'],
    }));
    const vis = sides.filter((s) => s.w > 0 && s.c);
    if (vis.length) {
      reg(el, 'stroke');
      p.stroke = { c: vis[0].c, w: sides.map((s) => (s.c ? s.w : 0)), dashed: /dashed|dotted/.test(vis[0].style) };
    }
    for (const s of parseShadows(cs.boxShadow)) {
      // "0 0 0 1px color" rings (Tailwind ring, outline buttons): a stroke draws
      // them exactly, and Figma does not render an inner shadow on a frame
      // without fill
      if (!s.x && !s.y && !s.blur && s.spread > 0 && !p.stroke) { p.stroke = { c: s.c, w: [s.spread, s.spread, s.spread, s.spread], align: s.inset ? 'INSIDE' : 'OUTSIDE' }; continue; }
      p.effects.push({ type: s.inset ? 'inner' : 'drop', ...s });
    }
    const bf = (cs.backdropFilter || cs.webkitBackdropFilter || '').match(/blur\(([\d.]+)px\)/);
    if (bf) p.effects.push({ type: 'bgblur', r: +bf[1] });
    const lf = (cs.filter || '').match(/^blur\(([\d.]+)px\)$/);
    if (lf) p.effects.push({ type: 'blur', r: +lf[1] });
    if (pseudoPaint(el)) rasterBg = true;
    p.has = p.fills.length > 0 || !!p.stroke || p.effects.length > 0 || rasterBg;
    p.rasterBg = rasterBg;
    return p;
  };

  // ---- text
  const WS_PRE = /^(pre|pre-wrap|pre-line|break-spaces)$/;
  const segStyle = (pel) => {
    reg(pel, 'text');
    const cs = getComputedStyle(pel);
    let fill = color(cs.webkitTextFillColor) || color(cs.color);
    let grad = null;
    if (!color(cs.webkitTextFillColor) && cs.webkitTextFillColor && cs.webkitTextFillColor !== cs.color) {
      // background-clip: text: use the gradient as the text fill
      for (let a = pel; a && a !== document.body; a = a.parentElement) {
        const acs = getComputedStyle(a);
        if (acs.backgroundClip === 'text' || acs.webkitBackgroundClip === 'text') {
          const g = parseLinear(splitTop(acs.backgroundImage)[0] || '');
          if (g) { const ar = a.getBoundingClientRect(); grad = { ...g, w: ar.width, h: ar.height }; }
          else fill = color(acs.backgroundColor) || fill;
          break;
        }
      }
    }
    const tt = cs.textTransform;
    return {
      fam: cs.fontFamily, wt: +cs.fontWeight || 400, it: /italic|oblique/.test(cs.fontStyle), size: px(cs.fontSize),
      c: fill || { r: 0, g: 0, b: 0, a: 1 }, grad, ls: cs.letterSpacing === 'normal' ? 0 : px(cs.letterSpacing),
      lh: cs.lineHeight === 'normal' ? null : px(cs.lineHeight),
      dec: /underline/.test(cs.textDecorationLine) ? 'UNDERLINE' : /line-through/.test(cs.textDecorationLine) ? 'STRIKETHROUGH' : null,
      tc: tt === 'uppercase' ? 'UPPER' : tt === 'lowercase' ? 'LOWER' : tt === 'capitalize' ? 'TITLE' : null,
    };
  };
  const align = (cs) => {
    const a = cs.textAlign;
    if (/center/.test(a)) return 'CENTER';
    if (a === 'right' || (a === 'end' && cs.direction !== 'rtl')) return 'RIGHT';
    if (a === 'justify') return 'JUSTIFIED';
    return 'LEFT';
  };
  const lineBoxes = (rects) => {
    const lines = [];
    for (const r of rects) {
      if (r.width < 0.5 || r.height < 0.5) continue;
      const mid = r.top + r.height / 2;
      let l = lines.find((L) => mid > L.top && mid < L.bottom);
      if (!l) { l = { top: r.top, bottom: r.bottom, left: r.left, right: r.right }; lines.push(l); }
      l.top = Math.min(l.top, r.top); l.bottom = Math.max(l.bottom, r.bottom);
      l.left = Math.min(l.left, r.left); l.right = Math.max(l.right, r.right);
    }
    return lines.sort((a, b) => a.top - b.top);
  };
  // Build a text node from segments and the line boxes the browser drew.
  const textNode = (segs, lines, cs, name) => {
    if (!segs.length || !lines.length) return null;
    const left = Math.min(...lines.map((l) => l.left)), right = Math.max(...lines.map((l) => l.right));
    const first = lines[0];
    const lh = segs[0].st.lh;
    const top = lh ? (first.top + first.bottom) / 2 - lh / 2 : first.top;
    stats.texts++;
    return { k: 'text', name: name || segs.map((s) => s.t).join('').slice(0, 40), segs, align: align(cs), lines: lines.length,
      x: left + sx, y: top + sy, w: right - left, h: lines[lines.length - 1].bottom - first.top };
  };
  const collapse = (s, pre) => (pre ? s : s.replace(/[\t\n\r\f ]+/g, ' '));
  const pushSeg = (segs, t, st) => {
    if (!t) return;
    const last = segs[segs.length - 1];
    if (last && JSON.stringify(last.st) === JSON.stringify(st)) last.t += t; else segs.push({ t, st });
  };
  const trimSegs = (segs) => {
    // collapse double spaces across segments, trim the ends
    let prevSpace = true;
    for (const s of segs) {
      let o = '';
      for (const ch of s.t) {
        if (ch === ' ' && prevSpace) continue;
        o += ch; prevSpace = ch === ' ' || ch === '\n';
      }
      s.t = o.replace(/ \n/g, '\n');
    }
    while (segs.length && !segs[segs.length - 1].t.trimEnd()) segs.pop();
    if (segs.length) segs[segs.length - 1].t = segs[segs.length - 1].t.replace(/[ ]+$/, '');
    return segs.filter((s) => s.t);
  };

  const REPLACED = new Set(['IMG', 'SVG', 'VIDEO', 'CANVAS', 'IFRAME', 'OBJECT', 'EMBED', 'INPUT', 'TEXTAREA', 'SELECT', 'PICTURE']);
  const inlinePlain = (el) => {
    const cs = getComputedStyle(el);
    if (cs.display === 'none') return true;
    if (cs.display !== 'inline' && cs.display !== 'contents') return false;
    if (REPLACED.has(el.tagName.toUpperCase())) return false;
    if (cs.position === 'absolute' || cs.position === 'fixed') return false;
    if (+cs.opacity < 1 || cs.visibility === 'hidden') return false; // faded-out words stay out of the run
    if (color(cs.backgroundColor) && cs.backgroundClip !== 'text') return false;
    if (px(cs.borderTopWidth) || px(cs.borderBottomWidth) || px(cs.borderLeftWidth) || px(cs.borderRightWidth)) return false;
    if (cs.boxShadow !== 'none' || pseudoPaint(el)) return false;
    // a gap the browser draws but a text run cannot (margin before a pronoun)
    if (px(cs.marginLeft) || px(cs.marginRight) || px(cs.paddingLeft) || px(cs.paddingRight)) return false;
    if (cs.backgroundImage !== 'none' && cs.backgroundClip !== 'text' && cs.webkitBackgroundClip !== 'text') return false;
    return [...el.children].every((c) => c.tagName === 'BR' || inlinePlain(c));
  };
  const isRichText = (el) => {
    let has = false;
    for (const n of el.childNodes) {
      if (n.nodeType === 3) { if (n.textContent.trim()) has = true; }
      else if (n.nodeType === 1) {
        if (n.tagName === 'BR') continue;
        if (!inlinePlain(n)) return false;
        if (n.textContent.trim()) has = true;
      }
    }
    return has;
  };
  const richText = (el, cs) => {
    const pre = WS_PRE.test(cs.whiteSpace);
    const segs = [];
    const rec = (node) => {
      for (const n of node.childNodes) {
        if (n.nodeType === 3) pushSeg(segs, collapse(n.textContent, pre), segStyle(n.parentElement));
        else if (n.nodeType === 1) {
          if (n.tagName === 'BR') pushSeg(segs, '\n', segs.length ? segs[segs.length - 1].st : segStyle(el));
          else if (getComputedStyle(n).display !== 'none') rec(n);
        }
      }
    };
    rec(el);
    const range = document.createRange();
    range.selectNodeContents(el);
    const lines = lineBoxes(range.getClientRects());
    const out = trimSegs(segs);
    // text-wrap: balance / pretty break lines in a way Figma cannot: keep the
    // browser's breaks as soft line breaks (U+2028)
    if (lines.length > 1 && /balance|pretty/.test((cs.textWrapStyle || '') + ' ' + (cs.textWrap || ''))) {
      const counts = lines.map(() => 0);
      const tw = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      const rg = document.createRange();
      for (let tn = tw.nextNode(); tn; tn = tw.nextNode()) {
        for (let i = 0; i < tn.data.length; i++) {
          if (/\s/.test(tn.data[i])) continue;
          rg.setStart(tn, i); rg.setEnd(tn, i + 1);
          const rr = rg.getClientRects()[0];
          if (!rr) continue;
          const mid = rr.top + rr.height / 2;
          const li = lines.findIndex((L) => mid >= L.top - 1 && mid <= L.bottom + 1);
          if (li >= 0) counts[li]++;
        }
      }
      let seen = 0, line = 0, limit = counts[0];
      for (const sg of out) {
        let t = '';
        for (const ch of sg.t) {
          if (/\s/.test(ch)) { if (seen >= limit && line < counts.length - 1) { t += '\u2028'; line++; limit += counts[line]; continue; } }
          else seen++;
          t += ch;
        }
        sg.t = t;
      }
    }
    return textNode(out, lines, cs);
  };
  // A text node among boxes, icons or images: one Figma text per drawn line.
  const looseText = (tn, out) => {
    const pel = tn.parentElement;
    const cs = getComputedStyle(pel);
    const pre = WS_PRE.test(cs.whiteSpace);
    const raw = tn.textContent;
    const s0 = raw.search(/\S/);
    if (s0 < 0) return;
    const e0 = raw.length - raw.match(/\s*$/)[0].length;
    // measure only the visible characters, so a trimmed space does not shift the text
    const range = document.createRange();
    range.setStart(tn, s0); range.setEnd(tn, e0);
    const lines = lineBoxes(range.getClientRects());
    if (!lines.length) return;
    const st = segStyle(pel);
    if (lines.length === 1) {
      const t = textNode(trimSegs([{ t: collapse(raw.slice(s0, e0), pre), st }]), lines, cs);
      if (t) { t.single = true; out.push(t); }
      return;
    }
    // split by line: find which line every character falls on
    const parts = lines.map(() => ({ t: '', box: null }));
    const r = document.createRange();
    for (let i = s0; i < e0; i++) {
      r.setStart(tn, i); r.setEnd(tn, i + 1);
      const rr = r.getClientRects()[0];
      let li = parts.length - 1;
      if (rr) { const mid = rr.top + rr.height / 2; const f = lines.findIndex((L) => mid >= L.top - 1 && mid <= L.bottom + 1); if (f >= 0) li = f; }
      parts[li].t += raw[i];
      if (rr && rr.width > 0 && /\S/.test(raw[i])) {
        const b = parts[li].box || (parts[li].box = { top: rr.top, bottom: rr.bottom, left: rr.left, right: rr.right });
        b.top = Math.min(b.top, rr.top); b.bottom = Math.max(b.bottom, rr.bottom); b.left = Math.min(b.left, rr.left); b.right = Math.max(b.right, rr.right);
      }
    }
    for (const p of parts) {
      if (!p.box) continue;
      const t = textNode(trimSegs([{ t: collapse(p.t, pre), st }]), [p.box], cs);
      if (t) { t.single = true; out.push(t); }
    }
  };

  // ---- svg markup with computed paint inlined
  const SVG_PROPS = ['fill', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'stroke-dasharray', 'stroke-miterlimit',
    'fill-rule', 'clip-rule', 'opacity', 'fill-opacity', 'stroke-opacity', 'stop-color', 'stop-opacity'];
  const svgMarkup = (svg, r) => {
    const clone = svg.cloneNode(true);
    const a = [svg, ...svg.querySelectorAll('*')], b = [clone, ...clone.querySelectorAll('*')];
    const drop = [];
    a.forEach((o, i) => {
      const c = b[i];
      const cs = getComputedStyle(o);
      if (cs.display === 'none' || cs.visibility === 'hidden') { if (i) drop.push(c); return; }
      for (const p of SVG_PROPS) {
        let v = cs.getPropertyValue(p);
        if (!v || v === 'normal' || (p === 'stroke-dasharray' && v === 'none')) continue;
        if (/^(fill|stroke|stop-color)$/.test(p) && v !== 'none' && !v.startsWith('url')) {
          const col = color(v);
          if (!col) v = 'none';
          else {
            v = 'rgb(' + [col.r, col.g, col.b].map((x) => Math.round(x * 255)).join(',') + ')';
            if (col.a < 1) c.setAttribute(p === 'stop-color' ? 'stop-opacity' : p + '-opacity', String(+(col.a * (parseFloat(cs.getPropertyValue(p === 'stop-color' ? 'stop-opacity' : p + '-opacity')) || 1)).toFixed(3)));
          }
        }
        if (v.startsWith('url')) v = v.replace(/url\(["']?[^#]*(#[^"')]+)["']?\)/, 'url($1)');
        c.setAttribute(p, v);
      }
      c.removeAttribute('class'); c.removeAttribute('style');
    });
    drop.forEach((d) => d.remove());
    // <use href="#x"> pointing outside this svg: copy the target in
    const defs = document.createElementNS('http://www.w3.org/2000/svg', 'defs');
    for (const u of clone.querySelectorAll('use')) {
      const href = u.getAttribute('href') || u.getAttribute('xlink:href') || '';
      if (href.startsWith('#') && !clone.querySelector(href)) {
        const t = document.querySelector(href);
        if (t) defs.appendChild(t.cloneNode(true));
      }
    }
    if (defs.childNodes.length) clone.insertBefore(defs, clone.firstChild);
    if (!clone.getAttribute('viewBox')) {
      const w0 = parseFloat(svg.getAttribute('width')) || r.w, h0 = parseFloat(svg.getAttribute('height')) || r.h;
      clone.setAttribute('viewBox', `0 0 ${w0} ${h0}`);
    }
    clone.setAttribute('width', String(Math.max(1, Math.round(r.w * 100) / 100)));
    clone.setAttribute('height', String(Math.max(1, Math.round(r.h * 100) / 100)));
    clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    return new XMLSerializer().serializeToString(clone);
  };

  const SEMANTIC = new Set(['HEADER', 'NAV', 'MAIN', 'SECTION', 'FOOTER', 'ARTICLE', 'ASIDE', 'FORM', 'BUTTON', 'A', 'UL', 'OL', 'LI']);
  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'META', 'LINK', 'TITLE']);

  // Paint order among siblings, close to CSS: negative z-index first, then
  // normal flow, then positioned boxes, then positive z-index. A sibling
  // without its own stacking context is lifted by the highest z-index inside
  // it (a popup deep in the DOM still paints over the panels after it).
  const makesContext = (cs) => (cs.position !== 'static' && cs.zIndex !== 'auto') || +cs.opacity < 1 || cs.transform !== 'none' ||
    cs.filter !== 'none' || cs.isolation === 'isolate' || cs.position === 'fixed' || cs.position === 'sticky' || cs.mixBlendMode !== 'normal';
  const innerZ = (el, depth) => {
    let z = 0;
    if (depth > 6) return 0;
    for (const c of el.children) {
      const ccs = getComputedStyle(c);
      if (ccs.display === 'none') continue;
      if (ccs.position !== 'static' && ccs.zIndex !== 'auto') z = Math.max(z, +ccs.zIndex || 0);
      else if (!makesContext(ccs)) z = Math.max(z, innerZ(c, depth + 1));
    }
    return z;
  };
  const zOf = (n) => {
    if (n.nodeType !== 1) return 0;
    const cs = getComputedStyle(n);
    if (cs.position !== 'static' && cs.zIndex !== 'auto') return +cs.zIndex || 0.1;
    const lifted = makesContext(cs) ? 0 : innerZ(n, 0);
    if (lifted > 0) return lifted;
    return cs.position !== 'static' ? 0.1 : 0;
  };
  const zOrder = (nodes) => nodes.map((n, i) => ({ n, z: zOf(n), i }))
    .sort((a, b) => a.z - b.z || a.i - b.i).map((o) => o.n);

  function walk(el, out) {
    if (count >= MAX_NODES) { stats.truncated = true; return; }
    const tag = el.tagName.toUpperCase();
    if (SKIP.has(tag)) return;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || +cs.opacity === 0) return;
    // display: contents has no box of its own: just its children
    if (cs.display === 'contents') {
      for (const n of zOrder([...el.childNodes])) {
        if (n.nodeType === 1) walk(n, out);
        else if (n.nodeType === 3 && cs.visibility !== 'hidden') looseText(n, out);
      }
      return;
    }
    // closed <details>, content-visibility: hidden
    if (el.checkVisibility && !el.checkVisibility({ contentVisibilityAuto: false })) return;
    const r = rect(el);
    // collapsed accordions: a clipped box of zero size shows nothing
    if ((r.w < 0.5 || r.h < 0.5) && (cs.overflowX !== 'visible' || cs.overflowY !== 'visible')) return;
    if (cs.position === 'fixed' && (r.y - sy > 160 || !(tag === 'HEADER' || tag === 'NAV' || el.querySelector('nav')))) { stats.skippedFixed++; return; }
    if (r.w > 0 && (r.x >= pageW || r.x + r.w <= 0 || r.y >= pageH)) return;
    if (cs.position === 'absolute' && r.w <= 1.5 && r.h <= 1.5 && cs.overflow !== 'visible') return; // sr-only
    if (cs.clip === 'rect(0px, 0px, 0px, 0px)') return;
    count++;
    const hidden = cs.visibility === 'hidden';

    // Things Figma cannot draw: photos, video, rotated or masked boxes.
    if (!hidden && (transformed(cs) || (cs.clipPath && cs.clipPath !== 'none') || (cs.maskImage && cs.maskImage !== 'none') ||
        (cs.webkitMaskImage && cs.webkitMaskImage !== 'none') || (cs.filter && cs.filter !== 'none' && !/^blur\([\d.]+px\)$/.test(cs.filter) && tag !== 'IMG'))) {
      if (r.w >= 1 && r.h >= 1) out.push(addRaster(el, 'subtree', r, cs));
      return;
    }
    if (['IMG', 'VIDEO', 'CANVAS', 'IFRAME', 'OBJECT', 'EMBED'].includes(tag)) {
      if (!hidden && r.w >= 1 && r.h >= 1) {
        const n = addRaster(el, 'self', r, cs);
        n.opacity = +cs.opacity < 1 ? +cs.opacity : undefined;
        out.push(n);
      }
      return;
    }
    if (tag === 'SVG') {
      if (hidden || r.w < 0.5 || r.h < 0.5) return;
      stats.svgs++;
      let markup = null;
      try { markup = svgMarkup(el, r); } catch { /* fall back to pixels */ }
      if (!markup) { out.push(addRaster(el, 'subtree', r, cs)); return; }
      const id = els.length; els.push(el);
      out.push({ k: 'svg', id, name: el.getAttribute('aria-label') || 'Icon', svg: markup, x: r.x, y: r.y, w: r.w, h: r.h, opacity: +cs.opacity < 1 ? +cs.opacity : undefined });
      return;
    }

    // An inline element (a highlight, a link) can wrap over several lines: its
    // box is one fragment per line and its text starts mid-line. Draw the
    // fragments, then place its text line by line.
    if (cs.display === 'inline') {
      const paint = hidden ? { has: false } : paintOf(el, cs, r);
      if (paint.has && !paint.rasterBg) {
        const frags = [...el.getClientRects()].filter((q) => q.width > 0.5 && q.height > 0.5);
        frags.forEach((q, i) => {
          const radius = paint.radius.map((v, j) => (frags.length === 1 || (i === 0 && (j === 0 || j === 3)) || (i === frags.length - 1 && (j === 1 || j === 2)) ? v : 0));
          out.push({ k: 'frame', name: nameOf(el) + (frags.length > 1 ? ' ' + (i + 1) : ''), x: q.left + sx, y: q.top + sy, w: q.width, h: q.height, clip: false,
            fills: paint.fills, stroke: paint.stroke, effects: paint.effects, radius, children: [] });
          stats.frames++;
        });
      } else if (paint.rasterBg && r.w > 0 && r.h > 0) out.push(addRaster(el, 'bg', r, cs));
      for (const n of zOrder([...el.childNodes])) {
        if (n.nodeType === 1) walk(n, out);
        else if (n.nodeType === 3 && !hidden) looseText(n, out);
      }
      return;
    }

    const paint = hidden ? { fills: [], effects: [], radius: [0, 0, 0, 0], has: false } : paintOf(el, cs, r);
    const clip = cs.overflowX !== 'visible' || cs.overflowY !== 'visible';
    const elKids = [...el.children].filter((c) => !SKIP.has(c.tagName.toUpperCase()));
    const isFlex = /flex|grid/.test(cs.display) && elKids.length >= 2;
    const makeFrame = paint.has || clip || +cs.opacity < 1 || SEMANTIC.has(tag) || !!el.id || isFlex || blend(cs);
    let target = out, frame = null;
    if (makeFrame && r.w > 0 && r.h > 0) {
      frame = { k: 'frame', name: nameOf(el), x: r.x, y: r.y, w: r.w, h: r.h, clip, children: [] };
      if (paint.rasterBg) {
        frame.children.push(addRaster(el, 'bg', r, cs));
        frame.radius = paint.radius;
      } else {
        Object.assign(frame, { fills: paint.fills, stroke: paint.stroke, effects: paint.effects, radius: paint.radius });
      }
      if (+cs.opacity < 1) frame.opacity = +cs.opacity;
      if (blend(cs)) frame.blend = blend(cs);
      stats.frames++;
      out.push(frame);
      target = frame.children;
    }

    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
      const val = tag === 'SELECT' ? (el.selectedOptions[0] || {}).text : el.value;
      const ph = !val && el.placeholder;
      const txt = val || ph;
      if (txt && el.type !== 'checkbox' && el.type !== 'radio' && el.type !== 'hidden') {
        const st = segStyle(el);
        if (ph) st.c = color(getComputedStyle(el, '::placeholder').color) || st.c;
        const lh = st.lh || st.size * 1.2;
        const cy = r.y + px(cs.paddingTop) + px(cs.borderTopWidth);
        const ch = r.h - px(cs.paddingTop) - px(cs.paddingBottom) - px(cs.borderTopWidth) - px(cs.borderBottomWidth);
        const top = tag === 'TEXTAREA' ? cy : cy + (ch - lh) / 2;
        const left = r.x + px(cs.paddingLeft) + px(cs.borderLeftWidth);
        target.push({ k: 'text', name: ph ? 'Placeholder' : 'Value', segs: [{ t: txt, st }], align: align(cs), lines: 1, single: true,
          x: left, y: top, w: r.w - (left - r.x) - px(cs.paddingRight), h: lh });
        stats.texts++;
      }
      return;
    }

    if (!hidden && isRichText(el)) {
      const t = richText(el, cs);
      if (t) target.push(t);
      return;
    }
    for (const n of zOrder([...el.childNodes])) {
      if (n.nodeType === 1) walk(n, target);
      else if (n.nodeType === 3 && !hidden) looseText(n, target);
    }
  }

  // ---- the page
  const htmlCs = getComputedStyle(document.documentElement), bodyCs = getComputedStyle(document.body);
  const pageBg = color(bodyCs.backgroundColor) || color(htmlCs.backgroundColor) || { r: 1, g: 1, b: 1, a: 1 };
  const root = { k: 'frame', name: document.title || location.hostname, x: 0, y: 0, w: pageW, h: pageH, clip: true,
    fills: [{ type: 'solid', c: { ...pageBg, a: 1 } }], children: [] };
  for (const el of [document.documentElement, document.body]) {
    const ecs = getComputedStyle(el);
    if (ecs.backgroundImage && ecs.backgroundImage !== 'none') root.children.push(addRaster(el, 'bg', { x: 0, y: 0, w: pageW, h: pageH }, ecs));
  }
  for (const n of zOrder([...document.body.childNodes])) {
    if (n.nodeType === 1) walk(n, root.children);
    else if (n.nodeType === 3) looseText(n, root.children);
  }
  return { root, rasters, stats, pageW, pageH, url: location.href, title: document.title };
}
/* eslint-enable no-undef */

export const SNAPSHOT_JS = (opts = {}) => `(${snapshotPage.toString()})(${JSON.stringify(opts)})`;

// Before the snapshot: load lazy images, play every scroll reveal, end every
// entry animation, then go back to the top.
export const PREPARE_JS = `(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  document.querySelectorAll('img[loading="lazy"]').forEach((i) => { i.loading = 'eager'; });
  const H = () => Math.max(document.documentElement.scrollHeight, document.body.scrollHeight);
  for (let y = 0; y < H(); y += Math.round(innerHeight * 0.6)) { scrollTo(0, y); await sleep(90); }
  scrollTo(0, H()); await sleep(400);
  await Promise.race([
    Promise.all([...document.images].filter((i) => !i.complete).map((i) => new Promise((r) => { i.onload = i.onerror = r; }))),
    sleep(6000),
  ]);
  scrollTo(0, 0); await sleep(500);
  for (const a of document.getAnimations()) {
    try { a.finish(); } catch { try { a.pause(); a.currentTime = 0; } catch {} }
  }
  for (const v of document.querySelectorAll('video')) { try { v.pause(); } catch {} }
  await sleep(250);
  return H();
})()`;

// CSS that hides the whole page except the element being captured.
export const ISOLATE_CSS = `
*, *::before, *::after { visibility: hidden !important; transition: none !important; caret-color: transparent !important; }
html:not([data-fc-t]), body:not([data-fc-t]) { background: transparent !important; }
[data-fc-t], [data-fc-t]::before, [data-fc-t]::after { visibility: visible !important; opacity: 1 !important; }
[data-fc-sub] *, [data-fc-sub] *::before, [data-fc-sub] *::after { visibility: visible !important; }
[data-fc-anc] { opacity: 1 !important; filter: none !important; }
[data-fc-sub] [data-fc-hid], [data-fc-sub] [data-fc-hid] *, [data-fc-sub] [data-fc-hid]::before, [data-fc-sub] [data-fc-hid]::after { visibility: hidden !important; }
[data-fc-notext] { -webkit-text-fill-color: transparent !important; text-shadow: none !important; }
[data-fc-notext]::before, [data-fc-notext]::after { -webkit-text-fill-color: revert !important; }
`;

// After the page switched theme: the new color of every element the snapshot
// colored, as light → dark pairs per use (fill, stroke, text).
export const PAIR_JS = `(() => {
  const cx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  const hex = (c) => {
    if (!c || c === 'transparent') return null;
    cx.clearRect(0, 0, 1, 1); cx.fillStyle = '#000'; cx.fillStyle = c; cx.fillRect(0, 0, 1, 1);
    const d = cx.getImageData(0, 0, 1, 1).data;
    return d[3] < 3 ? null : '#' + [d[0], d[1], d[2]].map((x) => x.toString(16).padStart(2, '0')).join('');
  };
  const read = (el) => { const cs = getComputedStyle(el);
    return { fill: hex(cs.backgroundColor), stroke: hex(cs.borderTopColor) || hex(cs.borderLeftColor), text: hex(cs.webkitTextFillColor) || hex(cs.color) }; };
  const out = [];
  for (const [el, kinds] of window.__fcPair) {
    const now = read(el), was = window.__fcPairLight.get(el);
    if (!was) continue;
    for (const k of Object.keys(kinds)) if (was[k] && now[k]) out.push([k, was[k], now[k]]);
  }
  return out;
})()`;

// Remember the light colors (the snapshot's map holds only the uses).
export const PAIR_LIGHT_JS = PAIR_JS.replace('const out = [];', 'window.__fcPairLight = new Map(); for (const [el] of window.__fcPair) window.__fcPairLight.set(el, read(el)); return true; const out = [];');

// Switch a page to its own dark theme without reloading: the system setting
// first (prefers-color-scheme, set over CDP by the caller), then a theme
// toggle button, then the class / attribute most theme systems use. Returns
// whether the page is dark now.
export const DARK_THEME_JS = `(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const cx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  const lum = () => {
    for (const el of [document.body, document.documentElement, document.elementFromPoint(innerWidth / 2, 40)]) {
      if (!el) continue;
      cx.clearRect(0, 0, 1, 1); cx.fillStyle = getComputedStyle(el).backgroundColor; cx.fillRect(0, 0, 1, 1);
      const d = cx.getImageData(0, 0, 1, 1).data;
      if (d[3] > 200) return (0.2126 * d[0] + 0.7152 * d[1] + 0.0722 * d[2]) / 255;
    }
    return 1;
  };
  if (lum() < 0.4) return 'system';
  const toggles = [...document.querySelectorAll('button, [role="button"], [role="switch"], a')].filter((b) =>
    /theme|dark|light|mode|night/i.test([b.getAttribute('aria-label'), b.title, b.textContent, b.id, typeof b.className === 'string' ? b.className : ''].join(' ')) && b.textContent.length < 40);
  for (const b of toggles.slice(0, 3)) {
    for (let i = 0; i < 2; i++) { b.click(); await sleep(500); if (lum() < 0.4) return 'toggle'; }
  }
  const html = document.documentElement;
  html.classList.remove('light'); html.classList.add('dark'); html.dataset.theme = 'dark'; html.style.colorScheme = 'dark';
  await sleep(400);
  if (lum() < 0.4) return 'class';
  html.classList.remove('dark'); delete html.dataset.theme; html.style.colorScheme = '';
  return null;
})()`;
