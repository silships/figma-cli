import { describe, it } from 'node:test';
import assert from 'node:assert';
import { existsSync } from 'fs';
import {
  linearGradientPaint, cornerAngle, cssFamilies, styleWeight, pickStyle, resolveFont, planBatches, finalizeTree, builderCode,
} from '../src/lib/web-to-figma.js';
import { SNAPSHOT_JS, PREPARE_JS } from '../src/lib/dom-snapshot.js';
import { withHeadlessPage } from '../src/lib/headless-page.js';
import { detectBrowser } from '../src/platform.js';

// apply a Figma gradientTransform (node space → gradient space)
const apply = (m, x, y) => [m[0][0] * x + m[0][1] * y + m[0][2], m[1][0] * x + m[1][1] * y + m[1][2]];
const close = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);
const red = { r: 1, g: 0, b: 0, a: 1 }, blue = { r: 0, g: 0, b: 1, a: 1 };

describe('linear gradients', () => {
  it('180deg runs top to bottom', () => {
    const p = linearGradientPaint({ angle: Math.PI, stops: [{ c: red }, { c: blue }] }, 200, 100);
    const [u0, v0] = apply(p.gradientTransform, 0.5, 0);
    const [u1, v1] = apply(p.gradientTransform, 0.5, 1);
    close(u0, 0); close(v0, 0.5); close(u1, 1); close(v1, 0.5);
    assert.deepStrictEqual(p.gradientStops.map((s) => s.position), [0, 1]);
  });
  it('90deg runs left to right', () => {
    const p = linearGradientPaint({ angle: Math.PI / 2, stops: [{ c: red }, { c: blue }] }, 300, 50);
    close(apply(p.gradientTransform, 0, 0.5)[0], 0);
    close(apply(p.gradientTransform, 1, 0.5)[0], 1);
  });
  it('"to top right" ends in the top right corner', () => {
    const a = cornerAngle('right top', 200, 100);
    const p = linearGradientPaint({ angle: a, stops: [{ c: red }, { c: blue }] }, 200, 100);
    close(apply(p.gradientTransform, 1, 0)[0], 1);
    close(apply(p.gradientTransform, 0, 1)[0], 0);
  });
  it('spreads missing stop positions and converts px', () => {
    const p = linearGradientPaint({ angle: Math.PI, stops: [{ c: red }, { c: red }, { c: blue, p: { px: 50 } }, { c: blue }] }, 100, 100);
    assert.deepStrictEqual(p.gradientStops.map((s) => +s.position.toFixed(3)), [0, 0.25, 0.5, 1]);
  });
});

describe('fonts', () => {
  it('reads next/font family names', () => {
    assert.deepStrictEqual(cssFamilies('__Inter_d65c78, __Inter_Fallback_d65c78, sans-serif'), ['Inter', 'sans-serif']);
    assert.deepStrictEqual(cssFamilies('"Inter Tight", system-ui'), ['Inter Tight', 'system-ui']);
  });
  it('maps style names to weights', () => {
    assert.deepStrictEqual(styleWeight('Semi Bold'), { w: 600, it: false });
    assert.deepStrictEqual(styleWeight('ExtraBold Italic'), { w: 800, it: true });
    assert.deepStrictEqual(styleWeight('Regular'), { w: 400, it: false });
  });
  it('picks the closest style', () => {
    const styles = ['Regular', 'Medium', 'Semi Bold', 'Bold', 'Italic', 'Bold Italic'];
    assert.strictEqual(pickStyle(styles, 600, false), 'Semi Bold');
    assert.strictEqual(pickStyle(styles, 700, true), 'Bold Italic');
    assert.strictEqual(pickStyle(styles, 550, false), 'Medium');
  });
  it('falls back to Inter and reports the missing family', () => {
    const avail = { inter: { family: 'Inter', styles: ['Regular', 'Bold'] } };
    assert.deepStrictEqual(resolveFont('"Fancy Sans", sans-serif', 700, false, avail), { family: 'Inter', style: 'Bold', substituted: 'Fancy Sans' });
    assert.strictEqual(resolveFont('Inter, sans-serif', 400, false, avail).substituted, false);
  });
});

describe('batches', () => {
  it('sends a frame too big for one eval as a shell, then its children', () => {
    const big = { k: 'frame', children: [{ k: 'img', data: 'x'.repeat(600) }, { k: 'img', data: 'y'.repeat(600) }] };
    const b = planBatches([{ k: 'text', chars: 'a' }, big], 1000);
    assert.strictEqual(b.length, 2);
    assert.strictEqual(b[1].shellOf, big);
    assert.strictEqual(b[1].nodes[0].children.length, 0);
    assert.strictEqual(planBatches(big.children, 1000).length, 2);
  });
});

describe('finalizeTree', () => {
  it('turns rasters into image layers and text runs into ranges', () => {
    const tree = { k: 'frame', w: 100, h: 100, fills: [{ type: 'solid', c: red }], children: [
      { k: 'raster', id: 0, name: 'Photo' },
      { k: 'text', w: 50, h: 20, segs: [{ t: 'Hi ', st: { fam: 'Inter', wt: 400, size: 16, c: red } }, { t: 'there', st: { fam: 'Inter', wt: 700, size: 16, c: blue } }] },
    ] };
    finalizeTree(tree, { 0: [{ x: 0, y: 0, w: 10, h: 10, data: 'AAAA' }] }, (st) => ({ family: 'Inter', style: st.wt === 700 ? 'Bold' : 'Regular' }));
    assert.strictEqual(tree.fills[0].type, 'SOLID');
    assert.strictEqual(tree.children[0].k, 'img');
    assert.strictEqual(tree.children[1].chars, 'Hi there');
    assert.deepStrictEqual(tree.children[1].ranges.map((r) => [r.s, r.e, r.font.style]), [[0, 3, 'Regular'], [3, 8, 'Bold']]);
  });
  it('builder code compiles', () => {
    assert.doesNotThrow(() => new Function('figma', 'return (async () => {' + builderCode({ parentId: null, fonts: [], nodes: [] }) + '})'));
  });
  it('snapshot scripts compile as browser expressions', () => {
    assert.doesNotThrow(() => new Function('return ' + SNAPSHOT_JS({})));
    assert.doesNotThrow(() => new Function('return ' + PREPARE_JS));
  });
});

// Runs the real snapshot in a headless Chrome on a small page.
const hasChrome = (() => { try { const b = detectBrowser(); return b && existsSync(b.path); } catch { return false; } })();
describe('snapshot of a real page', { skip: !hasChrome && 'no Chrome' }, () => {
  it('keeps cards, mixed text, pronoun gaps, rings and collapsed content right', async () => {
    const html = `<html><body style="margin:0;background:#f2f1e9;font-family:Inter,sans-serif">
      <section id="pricing" style="padding:40px">
        <div class="card" style="background:#fff;border-radius:22px;box-shadow:0 4px 12px rgba(0,0,0,.1);padding:24px;width:300px">
          <div style="display:flex;gap:8px"><b style="font-size:48px">$49</b> <span>/ month</span></div>
          <p>Speaker <b>Name</b><span style="margin-left:6px;font-size:11px">he/him</span></p>
          <p>Plain <b>bold</b> and <i>italic</i> text in one run</p>
          <span style="box-shadow:inset 0 0 0 1.5px #16161a;border-radius:99px;padding:8px 14px;display:inline-flex">Learn more</span>
          <div style="height:0;overflow:hidden"><p>Hidden answer</p></div>
          <details><summary>Question</summary><p>Closed answer</p></details>
          <div style="display:contents"><p>Inside contents</p></div>
        </div>
      </section></body></html>`;
    const { root, stats } = await withHeadlessPage('data:text/html,' + encodeURIComponent(html), { settleMs: 200 }, (p) => p.eval(SNAPSHOT_JS({})));
    const all = [];
    const walk = (n) => { all.push(n); (n.children || []).forEach(walk); };
    walk(root);
    const texts = all.filter((n) => n.k === 'text').map((n) => n.segs.map((s) => s.t).join(''));
    assert.ok(texts.includes('$49'), texts.join(' | '));
    assert.ok(texts.includes('Plain bold and italic text in one run'), 'one run with styled ranges');
    assert.ok(texts.includes('he/him') && texts.includes('Name'), 'a margin splits the run');
    assert.ok(texts.includes('Inside contents'), 'display: contents keeps its children');
    assert.ok(!texts.some((t) => /Hidden answer|Closed answer/.test(t)), 'collapsed content stays out');
    const card = all.find((n) => n.name === 'card');
    assert.strictEqual(card.radius[0], 22);
    assert.strictEqual(card.effects[0].type, 'drop');
    const pill = all.find((n) => n.k === 'frame' && n.stroke && n.stroke.w[0] === 1.5);
    assert.ok(pill, 'inset ring becomes a stroke');
    assert.strictEqual(stats.truncated, false);
  });
});

describe('font name variants', () => {
  it('finds Geist for GeistSans and sohne for sohne-var', async () => {
    const { familyCandidates } = await import('../src/lib/web-to-figma.js');
    assert.ok(familyCandidates('GeistSans').includes('Geist'));
    assert.ok(familyCandidates('sohne-var').includes('sohne'));
    assert.ok(familyCandidates('Open Sans').includes('Open Sans'));
    const avail = { geist: { family: 'Geist', styles: ['Regular', 'Medium'] }, inter: { family: 'Inter', styles: ['Regular'] } };
    assert.strictEqual(resolveFont('GeistSans, sans-serif', 500, false, avail).family, 'Geist');
  });
});

describe('balanced headlines', { skip: !hasChrome && 'no Chrome' }, () => {
  it('keeps the browser line breaks as soft breaks', async () => {
    const html = '<h2 style="width:520px;font:600 42px Inter,sans-serif;text-wrap:balance;margin:0">Build faster with the tools your whole team already knows</h2>';
    const { root } = await withHeadlessPage('data:text/html,' + encodeURIComponent(html), { settleMs: 200 }, (p) => p.eval(SNAPSHOT_JS({})));
    let t = null;
    const walk = (n) => { if (n.k === 'text') t = n; (n.children || []).forEach(walk); };
    walk(root);
    const chars = t.segs.map((s) => s.t).join('');
    assert.strictEqual(chars.split('\u2028').length, t.lines, chars);
    assert.strictEqual(chars.replace(/\u2028/g, ' '), 'Build faster with the tools your whole team already knows');
  });
});

describe('backgrounds that reach past their box', () => {
  it('move behind the sibling sections', () => {
    const tree = { k: 'frame', x: 0, y: 0, w: 100, h: 300, children: [
      { k: 'frame', name: 'about', x: 0, y: 0, w: 100, h: 100, children: [] },
      { k: 'frame', name: 'awards', x: 0, y: 100, w: 100, h: 100, children: [{ k: 'raster', id: 0, name: 'Background' }] },
    ] };
    finalizeTree(tree, { 0: [{ x: 0, y: 40, w: 100, h: 180, data: 'AA' }] }, () => ({ family: 'Inter', style: 'Regular' }));
    assert.deepStrictEqual(tree.children.map((c) => c.name), ['Background', 'about', 'awards']);
  });
});

describe('backgrounds that reach past several boxes', () => {
  it('move up until they fit', () => {
    const tree = { k: 'frame', x: 0, y: 0, w: 100, h: 400, children: [
      { k: 'frame', name: 'intro', x: 0, y: 0, w: 100, h: 100, children: [] },
      { k: 'frame', name: 'section', x: 0, y: 100, w: 100, h: 200, children: [
        { k: 'frame', name: 'card', x: 0, y: 150, w: 50, h: 50, children: [{ k: 'raster', id: 0, name: 'Glow' }] },
      ] },
    ] };
    finalizeTree(tree, { 0: [{ x: 0, y: 40, w: 100, h: 200, data: 'AA' }] }, () => ({ family: 'Inter', style: 'Regular' }));
    assert.deepStrictEqual(tree.children.map((c) => c.name), ['Glow', 'intro', 'section']);
  });
});

describe('capture bands', async () => {
  const { planBands } = await import('../src/lib/web-to-figma.js');
  it('groups small images that do not overlap, keeps big ones apart', () => {
    const jobs = [
      { id: 0, x: 0, y: 0, w: 100, h: 100 }, { id: 1, x: 200, y: 0, w: 100, h: 100 },
      { id: 2, x: 50, y: 50, w: 100, h: 100 }, // overlaps 0 and 1 → another band
      { id: 3, x: 0, y: 3000, w: 100, h: 100 },
      { id: 4, x: 0, y: 0, w: 1440, h: 21000 },
    ];
    const { bands, big } = planBands(jobs);
    assert.deepStrictEqual(big.map((j) => j.id), [4]);
    for (const b of bands) for (const a of b.jobs) for (const c of b.jobs) if (a !== c) assert.ok(!(a.x < c.x + c.w && a.x + a.w > c.x && a.y < c.y + c.h && a.y + a.h > c.y));
    assert.strictEqual(bands.flatMap((b) => b.jobs).length, 4);
  });
});
