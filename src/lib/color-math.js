// Color math for styleguide and dark mode: sRGB ↔ OKLab/OKLCH, clustering,
// and a dark variant that keeps each color's role and contrast.
//
// Colors are { r, g, b } in 0..1 (Figma's format), optional a.

const lin = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const gam = (c) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);
const clamp01 = (x) => Math.min(1, Math.max(0, x));

export function toOklab({ r, g, b }) {
  const R = lin(r), G = lin(g), B = lin(b);
  const l = Math.cbrt(0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * B);
  const m = Math.cbrt(0.2119034982 * R + 0.6806995451 * G + 0.1073969566 * B);
  const s = Math.cbrt(0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * B);
  return {
    L: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    a: 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    b: 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  };
}

export function fromOklab({ L, a, b }) {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return {
    r: clamp01(gam(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s)),
    g: clamp01(gam(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s)),
    b: clamp01(gam(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s)),
  };
}

export const toOklch = (c) => { const { L, a, b } = toOklab(c); return { L, C: Math.hypot(a, b), h: Math.atan2(b, a) }; };
export const fromOklch = ({ L, C, h }) => fromOklab({ L, a: C * Math.cos(h), b: C * Math.sin(h) });

export const labDistance = (c1, c2) => { const p = toOklab(c1), q = toOklab(c2); return Math.hypot(p.L - q.L, p.a - q.a, p.b - q.b); };

export function toHex({ r, g, b }) {
  return '#' + [r, g, b].map((x) => Math.round(clamp01(x) * 255).toString(16).padStart(2, '0')).join('');
}
export function fromHex(hex) {
  const h = hex.replace('#', '');
  return { r: parseInt(h.slice(0, 2), 16) / 255, g: parseInt(h.slice(2, 4), 16) / 255, b: parseInt(h.slice(4, 6), 16) / 255 };
}

// The dark-mode partner of a light-mode color.
// Dark text becomes light text and saturated accents keep their hue, a little
// lighter so they still read on a dark background. Light surfaces and borders
// keep their elevation: the page becomes the darkest surface and everything
// that differed from the page in light mode is lighter than it in dark mode,
// so cards and panels stay visible. pageL is the OKLCH lightness of the page.
export function darkVariant(c, role = 'bg', pageL = 1) {
  const { L, C, h } = toOklch(c);
  let L2, C2 = C;
  if (role === 'accent' && C > 0.08 && L > 0.3 && L < 0.85) {
    L2 = Math.min(0.85, L + (L < 0.6 ? 0.1 : 0.03));
  } else if (L >= 0.5 && role !== 'text') {
    L2 = Math.min(0.5, 0.17 + Math.abs(L - pageL) * 2); // page → 0.17, a white card on a cream page → 0.27
    C2 = C * (C > 0.08 ? 0.6 : 0.85);                       // tinted dark surfaces, not neon
  } else if (L >= 0.5) {
    L2 = 0.15 + (1 - L) * 0.85;                             // white text → near black
    C2 = C * 0.9;
  } else {
    L2 = 0.97 - L * 0.6;                                    // 0.15 → 0.88, 0.3 → 0.79, 0.45 → 0.7
    C2 = C * 0.9;
  }
  return fromOklch({ L: L2, C: C2, h });
}

// Group near-identical colors (anti-aliased duplicates, rounding) so a page
// with 200 slightly different greys gets a handful of tokens.
export function clusterColors(items, threshold = 0.012) {
  const clusters = [];
  for (const it of [...items].sort((x, y) => y.weight - x.weight)) {
    const hit = clusters.find((c) => Math.abs((c.a ?? 1) - (it.a ?? 1)) < 0.05 && labDistance(c, it) < threshold);
    if (hit) { hit.weight += it.weight; hit.members.push(it); for (const k of ['area', 'text', 'stroke']) hit[k] += it[k] || 0; }
    else clusters.push({ ...it, area: it.area || 0, text: it.text || 0, stroke: it.stroke || 0, members: [it] });
  }
  return clusters;
}
