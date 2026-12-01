import { describe, it } from 'node:test';
import assert from 'node:assert';
import { OUTLINE_JS } from '../src/lib/headless-page.js';

describe('read-url outline script', () => {
  it('compiles as a browser expression', () => {
    assert.doesNotThrow(() => new Function('return ' + OUTLINE_JS));
  });
  it('converts any CSS color through a canvas (oklch came out as "#0.34…")', () => {
    assert.match(OUTLINE_JS, /getImageData/);
  });
});
