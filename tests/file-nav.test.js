import { describe, it } from 'node:test';
import assert from 'node:assert';
import { normName, rankFiles, fileUrl, desktopUrl, findFilesCode, renameFileCode } from '../src/lib/file-nav.js';

const files = [
  { key: 'K1', name: 'CLI-Test', editor_type: 'design', source: 'recent' },
  { key: 'K2', name: 'CLI Experiments', editor_type: 'design', source: 'recent' },
  { key: 'K3', name: 'Call Test Two', editor_type: 'design', source: 'recent' },
  { key: 'K4', name: 'IDS-Zalando', editor_type: 'slides', source: 'recent' },
  { key: 'K5', name: 'Old CLI Test', editor_type: 'design', source: 'search', trashed_at: '2026-01-01' },
  { key: 'K2', name: 'CLI Experiments', editor_type: 'design', source: 'search' },
];

describe('file-nav: find a file by name', () => {
  it('spoken spacing and case find the exact file', () => assert.strictEqual(rankFiles(files, 'cli test')[0].key, 'K1'));
  it('number words match digits', () => assert.strictEqual(normName('Call Test 2'), normName('call test two')));
  it('exact beats contains', () => assert.strictEqual(rankFiles(files, 'Call Test Two')[0].key, 'K3'));
  it('prefix finds the file', () => assert.strictEqual(rankFiles(files, 'CLI Exp')[0].key, 'K2'));
  it('every word in any order', () => assert.strictEqual(rankFiles(files, 'experiments cli')[0].key, 'K2'));
  it('no duplicates from recent + search', () => assert.strictEqual(rankFiles(files, 'CLI Experiments').length, 1));
  it('trashed files never match', () => assert.ok(!rankFiles(files, 'Old CLI Test').some((f) => f.key === 'K5')));
  it('unknown names match nothing', () => assert.deepStrictEqual(rankFiles(files, 'xyzqq'), []));
  it('slides files get a slides url', () => assert.strictEqual(fileUrl(files[3]), 'https://www.figma.com/slides/K4'));
  it('the desktop app gets a figma:// link', () => assert.strictEqual(desktopUrl(files[0]), 'figma://design/K1'));
  it('page code compiles with quotes in the name', () => {
    assert.doesNotThrow(() => new Function(`return ${findFilesCode('Joe\'s "File"')}`));
    assert.doesNotThrow(() => new Function(`return ${renameFileCode('K1', 'Joe\'s "File"')}`));
  });
});
