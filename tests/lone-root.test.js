import { describe, it } from 'node:test';
import assert from 'node:assert';
import { FigmaClient } from '../src/figma-client.js';

describe('normalizeRoot: lone non-frame roots', () => {
  const c = new FigmaClient();
  for (const jsx of [
    '<Ellipse w={80} h={80} bg="#facc15" />',
    '<Icon name="lucide:home" size={20} />',
    '<Text size={24} weight="bold">Hello</Text>',
    '<Instance component="Button" />',
  ]) {
    it(`wraps ${jsx.slice(0, 12)}… in a temporary frame that is dissolved`, () => {
      const out = c.normalizeRoot(jsx);
      assert.match(out, /^<Frame name="__figma_cli_unwrap__"/);
      assert.ok(out.includes(jsx));
    });
  }
  it('leaves frames alone and turns a lone rectangle into a frame', () => {
    assert.strictEqual(c.normalizeRoot('<Frame w={10}></Frame>'), '<Frame w={10}></Frame>');
    assert.strictEqual(c.normalizeRoot('<Rectangle w={10} />'), '<Frame w={10} ></Frame>');
  });
});
