// Command: library — find and use components from team libraries by NAME.
//
// The Plugin API can import a library component only by its key and has no way
// to list or search library components. Figma's own Assets panel searches with
// POST /api/search/components from the logged-in page. In Browser Mode (and the
// desktop app) `eval` runs in that page, so the same request works here.
// It is Figma's internal endpoint: if it ever changes, `search` says so instead
// of guessing.
import chalk from 'chalk';
import { program, checkConnection, fastEval } from '../lib/cli-core.js';

const IMPORT_TIMEOUT_MS = 8000;

// Shared by both subcommands: search, keep only published results (key set).
const SEARCH_JS = `
  const search = async (query) => {
    if (typeof fetch !== 'function') throw new Error('library search needs Browser Mode or the desktop app (not Safe Mode)');
    const r = await fetch('/api/search/components', {
      method: 'POST', credentials: 'include', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query, open_file_key: figma.fileKey, product_type: 'design', entry_point: 'asset_panel' }),
    });
    if (!r.ok) throw new Error('Figma library search answered ' + r.status);
    const j = await r.json();
    return (j.meta || []).filter((m) => m.key && (m.type === 'component' || m.type === 'state_group'))
      .map((m) => ({ name: m.name, type: m.type === 'state_group' ? 'set' : 'component', key: m.key, library: m.file_name }))
      // Figma's search is fuzzy (AI ranking) and returns SOMETHING for any query.
      // Keep only hits that share a word with the request.
      .filter((h) => {
        const n = String(h.name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
        const words = String(query).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3);
        return words.some((w) => n.includes(w));
      });
  };`;

// Exported for unit tests.
export function searchCode(query) {
  return `(async () => { ${SEARCH_JS}
    return JSON.stringify(await search(${JSON.stringify(query)}));
  })()`;
}

export function useCode(query, { from, variant, into, timeoutMs = IMPORT_TIMEOUT_MS } = {}) {
  return `(async () => { ${SEARCH_JS}
    const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    // Resolve the target BEFORE creating anything: createInstance attaches to the
    // current page at once, so a bad --into would leave a stray instance behind.
    const into = ${JSON.stringify(into || '')};
    const parent = into ? await figma.getNodeByIdAsync(into) : null;
    if (into && (!parent || !('appendChild' in parent))) return JSON.stringify({ ok: false, error: 'no frame ' + into });
    let hits = await search(${JSON.stringify(query)});
    const from = ${JSON.stringify(from || '')};
    if (from) hits = hits.filter((h) => norm(h.library).includes(norm(from)));
    if (!hits.length) return JSON.stringify({ ok: false, error: 'no published library component matches ' + ${JSON.stringify(query)} });
    // Exact name first, then the search ranking.
    const q = norm(${JSON.stringify(query)});
    const hit = hits.find((h) => norm(h.name) === q) || hits[0];
    const bounded = (p) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('library import did not answer (is the library published?)')), ${Number(timeoutMs)}))]);
    let comp;
    if (hit.type === 'set') {
      const set = await bounded(figma.importComponentSetByKeyAsync(hit.key));
      const want = ${JSON.stringify(variant || '')}.split(',').map((p) => norm(p)).filter(Boolean);
      comp = want.length ? set.children.find((c) => { const n = norm(c.name); return want.every((w) => n.includes(w)); }) : null;
      if (want.length && !comp) return JSON.stringify({ ok: false, error: 'no variant ' + ${JSON.stringify(variant || '')} + ' in ' + hit.name, variants: set.children.map((c) => c.name) });
      comp = comp || set.defaultVariant || set.children[0];
    } else {
      comp = await bounded(figma.importComponentByKeyAsync(hit.key));
    }
    const inst = comp.createInstance();
    if (parent) {
      parent.appendChild(inst);
    } else {
      // Free spot right of everything on the page, so nothing overlaps.
      const kids = figma.currentPage.children.filter((n) => n !== inst);
      const right = kids.reduce((m, n) => Math.max(m, n.x + n.width), 0);
      const top = kids.length ? Math.min(...kids.map((n) => n.y)) : 0;
      figma.currentPage.appendChild(inst);
      inst.x = Math.round(right + 100); inst.y = Math.round(top);
    }
    return JSON.stringify({ ok: true, id: inst.id, name: inst.name, component: hit.name, variant: comp.name, library: hit.library,
      size: Math.round(inst.width) + 'x' + Math.round(inst.height), parent: inst.parent.name });
  })()`;
}

const parse = (res) => { if (typeof res === 'string') { try { return JSON.parse(res); } catch {} } return res; };

const library = program
  .command('library')
  .description('Find and use components from the team libraries enabled for your account');

library
  .command('search <query>')
  .description('Search published library components by name (what the Assets panel finds)')
  .action(async (query) => {
    await checkConnection();
    let hits;
    try { hits = parse(await fastEval(searchCode(query))); } catch (e) {
      console.error(chalk.red('✗ ' + e.message)); process.exit(1);
    }
    if (!Array.isArray(hits) || !hits.length) { console.log(chalk.yellow(`No published library component matches "${query}".`)); process.exit(0); }
    for (const h of hits) console.log(`${h.name}  ${chalk.gray(`(${h.type}, ${h.library})`)}`);
    process.exit(0);
  });

library
  .command('use <query>')
  .description('Drop an instance of a library component, found by name')
  .option('--from <library>', 'only components from this library (file name, substring)')
  .option('--variant <props>', 'variant to use, e.g. "variant=secondary" or "size=large, state=hover"')
  .option('--into <frameId>', 'put the instance inside this frame (default: free spot on the page)')
  .action(async (query, options) => {
    await checkConnection();
    let res;
    try { res = parse(await fastEval(useCode(query, options))); } catch (e) {
      console.error(chalk.red('✗ ' + e.message)); process.exit(1);
    }
    if (!res || !res.ok) {
      console.error(chalk.red(`✗ ${res?.error || 'could not use ' + query}`), res?.variants ? chalk.gray('Variants: ' + res.variants.join(' | ')) : '');
      process.exit(1);
    }
    console.log(chalk.green(`✓ ${res.id} instance of "${res.component}" (${res.variant}) from ${res.library}, ${res.size}, in ${res.parent}`));
    process.exit(0);
  });
