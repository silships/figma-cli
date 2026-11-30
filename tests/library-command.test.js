import { describe, it } from 'node:test';
import assert from 'node:assert';
import { searchCode, useCode } from '../src/commands/library.js';

// The eval code is built from user input: it must stay valid JavaScript for any
// query and keep the guards that stop a fuzzy hit or a hanging import.
describe('library command code', () => {
  const compiles = (code) => assert.doesNotThrow(() => new Function(`return ${code}`));

  it('search code compiles with quotes in the query', () => compiles(searchCode('Joe\'s "Button"')));
  it('use code compiles with every option', () => compiles(useCode('Button', { from: 'IDS', variant: 'size=large, state=hover', into: '1:2' })));
  it('uses Figma\'s component search endpoint', () => assert.match(searchCode('x'), /\/api\/search\/components/));
  it('drops hits that share no word with the request, in search and use (fuzzy search)', () => {
    assert.match(searchCode('Widget'), /words\.some/);
    assert.match(useCode('Widget'), /words\.some/);
  });
  it('checks --into before creating the instance (no stray instance on a bad id)', () => {
    const code = useCode('Button', { into: '1:2' });
    assert.ok(code.indexOf("'no frame '") < code.indexOf('comp.createInstance()'));
  });
  it('bounds the library import (an unpublished key never settles)', () => assert.match(useCode('Button'), /did not answer/));
  it('only published components (with a key) are used', () => assert.match(searchCode('x'), /filter\(\(m\) => m\.key/));
});
