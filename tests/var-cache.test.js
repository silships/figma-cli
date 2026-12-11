import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FigmaClient } from '../src/figma-client.js';

// Runs the generated variable-loading code against a fake Plugin API.
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const loader = (code) => {
  const start = code.indexOf('const __varsKey');
  assert.ok(start >= 0, 'render must check whether the variables changed');
  const end = code.indexOf('const vars = globalThis.__varsCache;', start);
  return new AsyncFunction('figma', 'globalThis', code.slice(start, end) + '\nreturn Object.keys(globalThis.__varsCache);');
};
const fake = () => {
  const vars = [{ id: 'v1', name: 'primary', variableCollectionId: 'c1' }];
  const reads = { all: 0 };
  return { vars, reads, figma: { variables: {
    getLocalVariableCollectionsAsync: async () => [{ id: 'c1', name: 'Tokens', variableIds: vars.map((v) => v.id) }],
    getLocalVariablesAsync: async () => { reads.all++; return [...vars]; },
  } } };
};

const JSX = '<Frame name="A" w={10} h={10} bg="var:primary" />';
const paths = {
  render: async () => new FigmaClient().parseJSX(JSX),
  'render-batch': async () => new FigmaClient().parseJSXBatch([JSX]),
};

for (const [name, build] of Object.entries(paths)) {
  test(`${name}: a variable created or deleted since the last render is noticed at once`, async () => {
    const load = loader(await build());
    const { figma, vars, reads } = fake();
    const g = {};
    assert.deepEqual(await load(figma, g), ['primary']);
    await load(figma, g);
    assert.equal(reads.all, 1, 'unchanged variables come from the cache');
    vars.push({ id: 'v2', name: 'accent', variableCollectionId: 'c1' });
    assert.ok((await load(figma, g)).includes('accent'));
    vars.splice(0, 1);
    assert.deepEqual(await load(figma, g), ['accent']);
  });
}
