import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { toCss, toDtcg, toTailwind } from '../src/lib/token-export.js';

const alias = (id) => ({ type: 'VARIABLE_ALIAS', id });
const v = (id, name, type, collection, values, extra = {}) => ({ id, name, type, collection, values, scopes: [], description: '', ...extra });
const black = { r: 0, g: 0, b: 0, a: 1 }, white = { r: 1, g: 1, b: 1, a: 1 };

const list = [
  v('1', 'gray/900', 'COLOR', 'p', { p1: black }),
  v('2', 'gray/0', 'COLOR', 'p', { p1: white }),
  v('3', 'text/primary', 'COLOR', 's', { light: alias('1'), dark: alias('2') }),
  v('4', 'overlay', 'COLOR', 's', { light: { ...black, a: 0.5 }, dark: { ...white, a: 0.5 } }),
  v('5', 'Space / 4', 'FLOAT', 'p', { p1: 16 }),
  v('6', 'weight/bold', 'FLOAT', 'p', { p1: 700 }, { scopes: ['FONT_WEIGHT'] }),
  v('7', 'brand', 'COLOR', 's', { light: alias('lib'), dark: alias('gone') }),
  v('8', 'accent', 'COLOR', 'p', { p1: white }),
  v('9', 'accent', 'COLOR', 's', { light: alias('8'), dark: alias('8') }),
];
const data = {
  order: list.map((x) => x.id),
  variables: Object.fromEntries([...list, v('lib', 'lib/blue', 'COLOR', 'remote', { r1: { r: 0, g: 0, b: 1, a: 1 } })].map((x) => [x.id, x])),
  collections: {
    p: { id: 'p', name: 'Primitives', defaultMode: 'p1', modes: [{ modeId: 'p1', name: 'Value' }] },
    s: { id: 's', name: 'Semantic', defaultMode: 'light', modes: [{ modeId: 'light', name: 'Light' }, { modeId: 'dark', name: 'Dark' }] },
    remote: { id: 'remote', name: 'Lib', defaultMode: 'r1', modes: [{ modeId: 'r1', name: 'Value' }] },
  },
};

describe('variable export', () => {
  const css = toCss(data);
  const [light, dark] = css.split('\n\n');

  it('css: aliases stay references, alpha survives, units follow the scope', () => {
    assert.doesNotMatch(css, /NaN|undefined|null|\[object/);
    assert.match(light, /^:root \{/);
    assert.match(light, /--text-primary: var\(--gray-900\);/);
    assert.match(light, /--overlay: #00000080;/);
    assert.match(light, /--Space-4: 16px;/);
    assert.match(light, /--weight-bold: 700;/);
  });

  it('css: the dark mode gets its own block', () => {
    assert.match(dark, /^\.dark, \[data-theme="dark"\] \{/);
    assert.match(dark, /--text-primary: var\(--gray-0\);/);
    assert.match(dark, /--overlay: #ffffff80;/);
  });

  it('css: a library target is inlined, a missing one is left out', () => {
    assert.match(light, /--brand: #0000ff;/);
    assert.doesNotMatch(dark, /--brand/);
  });

  it('css: the same name in two collections does not reference itself', () => {
    assert.match(light, /--Primitives-accent: #ffffff;/);
    assert.match(light, /--Semantic-accent: var\(--Primitives-accent\);/);
  });

  it('tailwind: aliases resolve to colors', () => {
    const { colors } = JSON.parse(toTailwind(data)).theme.extend;
    assert.equal(colors.text.primary, '#000000');
    assert.equal(colors.overlay, '#00000080');
    assert.equal(colors.brand, '#0000ff');
  });

  it('dtcg: aliases are references and other modes are kept', () => {
    const t = JSON.parse(toDtcg(data));
    assert.equal(t.text.primary.$value, '{gray.900}');
    assert.deepEqual(t.text.primary.$extensions['com.figma'].modes, { Dark: '{gray.0}' });
    assert.equal(t.brand.$value, '#0000ff');
  });

  it('a circular alias ends', () => {
    const loop = { ...data, order: ['a'], variables: { a: v('a', 'a', 'COLOR', 'p', { p1: alias('b') }), b: v('b', 'b', 'COLOR', 'p', { p1: alias('b') }) } };
    assert.equal(toCss(loop), ':root {\n\n}');
  });
});
