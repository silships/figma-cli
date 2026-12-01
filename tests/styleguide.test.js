import { describe, it } from 'node:test';
import assert from 'node:assert';
import { toOklch, fromHex, toHex, darkVariant, clusterColors } from '../src/lib/color-math.js';
import { planColors, planTypes, shortName, styleguideJsx, weightWord, inject, ANALYZE_JS, TOKENS_JS, BIND_JS, FILL_JS, DARK_JS, FIND_MODE_JS, RESOLVE_JS } from '../src/lib/styleguide.js';

const L = (hex) => toOklch(fromHex(hex)).L;

describe('color math', () => {
  it('round-trips through OKLab', () => {
    for (const h of ['#16161a', '#f0ede4', '#5b5bd6', '#ff3b30']) assert.strictEqual(toHex(fromHex(h)), h);
  });
  it('flips text and keeps surfaces in elevation order', () => {
    const page = L('#f0ede4');
    const darkPage = L(toHex(darkVariant(fromHex('#f0ede4'), 'bg', page)));
    const darkCard = L(toHex(darkVariant(fromHex('#ffffff'), 'bg', page)));
    assert.ok(darkPage < 0.22, 'page becomes dark');
    assert.ok(darkCard > darkPage, 'a card stays lighter than the page');
    assert.ok(L(toHex(darkVariant(fromHex('#16161a'), 'text', page))) > 0.8, 'dark text becomes light');
    assert.ok(L(toHex(darkVariant(fromHex('#ffffff'), 'text', page))) < 0.3, 'white text on a dark button becomes dark');
  });
  it('keeps the hue of accents', () => {
    const a = toOklch(fromHex('#5b5bd6')), d = toOklch(darkVariant(fromHex('#5b5bd6'), 'accent'));
    assert.ok(Math.abs(a.h - d.h) < 0.05);
  });
  it('clusters near-identical colors', () => {
    const c = clusterColors([{ ...fromHex('#16161a'), weight: 5 }, { ...fromHex('#17171b'), weight: 1 }, { ...fromHex('#ff0000'), weight: 1 }]);
    assert.strictEqual(c.length, 2);
  });
});

const analysis = {
  bg: '#f0ede4',
  colors: [
    { hex: '#f0ede4', area: 3e7, text: 0, stroke: 0, grad: 0 },
    { hex: '#ffffff', area: 2e6, text: 40, stroke: 0, grad: 0 },
    { hex: '#16161a', area: 2e4, text: 4000, stroke: 2, grad: 0 },
    { hex: '#58585e', area: 0, text: 2000, stroke: 0, grad: 0 },
    { hex: '#5b5bd6', area: 5e4, text: 0, stroke: 0, grad: 0 },
  ],
  types: [
    { key: 'a', family: 'Inter', style: 'Bold', size: 64, chars: 40, sample: 'Hero', lineHeight: { unit: 'PIXELS', value: 70 }, letterSpacing: { unit: 'PIXELS', value: -1 } },
    { key: 'b', family: 'Inter', style: 'Regular', size: 16, chars: 4000, sample: 'Body copy', lineHeight: { unit: 'AUTO' }, letterSpacing: { unit: 'PIXELS', value: 0 } },
    { key: 'c', family: 'Inter', style: 'Regular', size: 16, chars: 100, sample: 'Other', lineHeight: { unit: 'PIXELS', value: 20 }, letterSpacing: { unit: 'PIXELS', value: 0 } },
  ],
};

describe('planning', () => {
  it('gives white text and white cards separate tokens', () => {
    const { tokens, bindMap } = planColors(analysis);
    assert.ok(tokens.find((t) => t.name === 'bg/page'));
    assert.strictEqual(bindMap.text['#16161a'], 'text/primary');
    assert.strictEqual(bindMap.text['#ffffff'], 'text/inverse');
    assert.ok(bindMap.fill['#ffffff'].startsWith('bg/'));
    assert.ok(bindMap.fill['#5b5bd6'].startsWith('accent/'));
  });
  it('names text styles by size and weight without clashes', () => {
    const t = planTypes(analysis, 'Acme');
    assert.deepStrictEqual(t.map((x) => x.name), ['Display/Bold', 'Body L/Regular', 'Body L/Regular 16']);
    assert.strictEqual(t[0].full, 'Acme/Display/Bold');
  });
  it('shortens page titles', () => {
    assert.strictEqual(shortName('Acme Conference 2027 | Online for Designers'), 'Acme Conference 2027');
    assert.strictEqual(weightWord('Semi Bold'), 'semibold');
  });
  it('builds the styleguide JSX with variable bindings and text styles', () => {
    const { tokens } = planColors(analysis);
    const jsx = styleguideJsx({ prefix: 'Acme', source: 'Home', tokens, types: planTypes(analysis, 'Acme'), radii: { 16: 4 }, shadows: [], grads: [], picks: { buttons: ['1:2'] }, darkModes: true });
    assert.match(jsx, /bg="var:bg\/page"/);
    assert.match(jsx, /textStyle="Acme\/Display\/Bold"/);
    assert.match(jsx, /name="Slot buttons"/);
  });
  it('Figma scripts compile', () => {
    for (const code of [ANALYZE_JS, TOKENS_JS, BIND_JS, FILL_JS, DARK_JS, FIND_MODE_JS, RESOLVE_JS]) {
      assert.doesNotThrow(() => new Function('figma', 'return (async () => {' + inject(code, {}) + '})'));
    }
  });
});
