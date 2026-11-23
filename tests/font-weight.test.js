import { describe, it } from 'node:test';
import assert from 'node:assert';
import { FigmaClient } from '../src/figma-client.js';

describe('weightToStyle', () => {
  const c = new FigmaClient();
  it('maps CSS numbers to Figma styles', () => {
    assert.strictEqual(c.weightToStyle(400), 'Regular');
    assert.strictEqual(c.weightToStyle(600), 'Semi Bold');
    assert.strictEqual(c.weightToStyle('700'), 'Bold');
    assert.strictEqual(c.weightToStyle(900), 'Black');
    assert.strictEqual(c.weightToStyle(650), 'Bold');
  });
  it('accepts hyphens, spaces and capitals', () => {
    assert.strictEqual(c.weightToStyle('semi-bold'), 'Semi Bold');
    assert.strictEqual(c.weightToStyle('Extra Bold'), 'Extra Bold');
  });
  it('keeps names, italic and the Regular default', () => {
    assert.strictEqual(c.weightToStyle('bold'), 'Bold');
    assert.strictEqual(c.weightToStyle(undefined), 'Regular');
    assert.strictEqual(c.weightToStyle(700, true), 'Bold Italic');
    assert.strictEqual(c.weightToStyle(400, true), 'Italic');
  });
});
