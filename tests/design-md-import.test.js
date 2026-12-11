// `import DESIGN.md` creates every token it can and names the ones it cannot (#58).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseDesignMd, paletteImport, summarizeForLLM } from '../src/design-md.js';

const load = (text) => {
  const f = join(mkdtempSync(join(tmpdir(), 'design-md-')), 'DESIGN.md');
  writeFileSync(f, text);
  return parseDesignMd(f);
};
// Just enough of the Variables API; `.` in a name throws like in Figma.
const fakeFigma = () => {
  const vars = [], cols = [];
  return { vars, variables: {
    getLocalVariableCollectionsAsync: async () => cols,
    getLocalVariablesAsync: async () => [...vars],
    createVariableCollection: (name) => { const c = { id: 'c' + cols.length, name, modes: [{ modeId: 'm' }] }; cols.push(c); return c; },
    createVariable: (name, col, type) => {
      if (/[.{}]/.test(name)) throw new Error('invalid variable name');
      const v = { name, type, variableCollectionId: col.id, setValueForMode(_, value) { this.value = value; } };
      vars.push(v); return v;
    },
  } };
};
const run = (figma, parsed) => new Function('figma', 'return ' + paletteImport(parsed, 'Repro').code)(figma);

const REPRO = `---
name: Repro
colors:
  primary: "#2F6B4F"
  on-primary: "#FEFEFE"
  inverse: "#FDFDFD"
  overlay: "#3A3F3D99"
  short: "#fff"
  modern: "oklch(0.7 0.1 200)"
typography:
  body-md:
    fontFamily: Inter
    fontSize: 16px
rounded:
  md: 8px
spacing:
  md: 16px
  space-md: 20px
  fluid: "clamp(1rem, 2vw, 2rem)"
---
`;

test('creates on-* colors, 8-digit hex with alpha, short hex, radii and spacing', async () => {
  const figma = fakeFigma();
  const result = await run(figma, load(REPRO));
  const by = Object.fromEntries(figma.vars.map((v) => [v.name, v]));
  assert.deepEqual(Object.keys(by).sort(), ['inverse', 'md', 'on-primary', 'overlay', 'primary', 'short', 'space-md', 'spacing-md'].sort());
  assert.equal(Math.round(by.overlay.value.a * 255), 0x99);
  assert.equal(by.primary.value.a, 1);
  assert.deepEqual(by.short.value, { r: 1, g: 1, b: 1, a: 1 });
  assert.equal(by.md.value, 8);          // the radius keeps its name
  assert.equal(by['spacing-md'].value, 16); // a spacing step with the same name gets a prefix
  assert.equal(result.created, 8);
});

test('names everything that did not become a variable', () => {
  const { skipped } = paletteImport(load(REPRO), 'Repro');
  const text = skipped.join('\n');
  assert.match(text, /modern/);
  assert.match(text, /fluid/);
  assert.match(text, /body-md/);
  assert.doesNotMatch(text, /on-primary|overlay|space-md/);
});

test('a second import keeps what is there and says so', async () => {
  const figma = fakeFigma();
  await run(figma, load(REPRO));
  const again = await run(figma, load(REPRO));
  assert.equal(again.created, 0);
  assert.equal(again.kept, 8);
});

test('a name Figma refuses is reported, the rest is created', async () => {
  const figma = fakeFigma();
  const result = await run(figma, load('---\nname: R\ncolors:\n  primary: "#000000"\nspacing:\n  "0.5": 2px\n---\n'));
  assert.equal(result.created, 1);
  assert.deepEqual(result.failed.map((f) => f.name), ['0.5']);
});

test('the base unit of an extracted file is a note, not a token', async () => {
  const figma = fakeFigma();
  const md = '## Machine-readable tokens\n\n```json design-tokens\n{"color":{"a":"#000000"},"spacing":{"base-unit":8}}\n```\n';
  let parsed; try { parsed = load(md); } catch { parsed = { tokens: { color: { a: '#000000' }, spacing: { 'base-unit': 8 } }, meta: {} }; }
  await run(figma, parsed);
  assert.deepEqual(figma.vars.map((v) => v.name), ['a']);
});

test('the summary lists the spacing tokens', () => {
  assert.match(summarizeForLLM(load(REPRO)), /Spacing tokens \(2\): md, space-md/);
});
