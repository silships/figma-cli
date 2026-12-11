// Pure helpers for `figma-cli open` / `figma-cli new`: find a Figma file by a
// spoken or typed name. No I/O here, so tests run without Figma.

// Speech-to-text writes "Call Test 2" or "Call Test Two": number words become
// digits on both sides, so either spelling finds the file.
const NUMS = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eins: 1, zwei: 2, drei: 3, vier: 4, fünf: 5, sechs: 6, sieben: 7, acht: 8, neun: 9, zehn: 10,
};
const NUM_WORD = new RegExp(`(?<![\\p{L}])(?:${Object.keys(NUMS).join('|')})(?![\\p{L}])`, 'giu');

export const normName = (s) => String(s || '').toLowerCase()
  .replace(NUM_WORD, (w) => NUMS[w.toLowerCase()])
  .normalize('NFKD').replace(/[^a-z0-9]/g, '');

// Editor type → URL path segment.
const PATH = { design: 'design', whiteboard: 'board', slides: 'slides', sites: 'site', cooper: 'buzz', figmake: 'make' };

export function fileUrl(f) {
  return `https://www.figma.com/${PATH[f.editor_type] || 'design'}/${f.key}`;
}

// The same file as a link for the Figma desktop app.
export function desktopUrl(f) {
  return `figma:/${new URL(fileUrl(f)).pathname}`;
}

// files: [{ key, name, editor_type, source }] with recent files first.
// Exact name > name starts with the query > name contains it > every query
// word appears. Ties keep the input order (recent before search). Trashed
// files never match.
export function rankFiles(files, query) {
  const q = normName(query);
  if (q.length < 2) return [];
  const words = String(query).toLowerCase().split(/[^\p{L}\p{N}]+/u).map(normName).filter((w) => w.length >= 2);
  const seen = new Set();
  const scored = [];
  files.forEach((f, i) => {
    if (!f || !f.key || seen.has(f.key) || f.trashed_at || f.deleted_at) return;
    seen.add(f.key);
    const n = normName(f.name);
    let score = 0;
    if (n === q) score = 4;
    else if (n.startsWith(q)) score = 3;
    else if (n.includes(q)) score = 2;
    else if (words.length > 1 && words.every((w) => n.includes(w))) score = 1;
    if (score) scored.push({ f, score, i });
  });
  return scored.sort((a, b) => b.score - a.score || a.i - b.i).map((x) => x.f);
}

// Page-context code: recent files plus Figma's own file search, both with the
// logged-in session of the tab it runs in.
export function findFilesCode(query) {
  return `(async () => {
    const get = async (u) => { const r = await fetch(u, { credentials: 'include' }); if (!r.ok) throw new Error('Figma answered ' + r.status + ' for ' + u.split('?')[0]); return r.json(); };
    const pick = (f, source) => ({ key: f.key, name: f.name, editor_type: f.editor_type, trashed_at: f.trashed_at, deleted_at: f.deleted_at, source });
    const recent = ((await get('/api/recent_files')).meta?.recent_files || []).map((f) => pick(f, 'recent'));
    let found = [];
    try {
      const s = await get('/api/search/full_results?search_model_type=files&desc=true&sort=relevancy&query=' + encodeURIComponent(${JSON.stringify(query)}));
      found = (s.meta?.results || []).map((r) => r.model).filter(Boolean).map((f) => pick(f, 'search'));
    } catch {}
    return JSON.stringify(recent.concat(found));
  })()`;
}

export function renameFileCode(key, name) {
  return `(async () => {
    const r = await fetch('/api/files/' + ${JSON.stringify(key)}, { method: 'PUT', credentials: 'include',
      headers: { 'content-type': 'application/json', 'x-csrf-bypass': 'yes' }, body: JSON.stringify({ name: ${JSON.stringify(name)} }) });
    return r.ok ? 'ok' : 'Figma answered ' + r.status;
  })()`;
}
