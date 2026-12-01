// Pure helpers of call mode: no Figma, no model, no I/O. Unit-tested in
// tests/call-mode-lib.test.js.

// Word boundaries that understand umlauts and ß. JS \b only knows ASCII, so
// "grün", "weiß" and "fünf" never matched.
const W = (alts) => new RegExp(`(?<![\\p{L}\\p{N}])(?:${alts})(?![\\p{L}\\p{N}])`, 'iu');

// Speech-to-text writes a German "Figma" as "Fichma", "Fishma", "Fichmer" or
// "FIMA" (measured with Whisper and Apple's recognizer), so those count too.
// Wake word only counts at the START of a sentence ("Figma, …" / "Hey Figma …").
// "We built it in Figma" or "Today we want to design something" never trigger.
export const WAKE = new RegExp(process.env.CALL_WAKE ||
  '(?:^|[.!?]\\s+)\\W*(?:(?:hey|okay|ok|hi)[\\s,]+)?(?:f|v|ph|p)[iy](?:g+|ch|sch|sh|ck|k)?\\s?m[aäe]h?r?\\b[\\s,.:!?-]*', 'i');

// "undo" / "mach das rückgängig", optionally after the wake word.
export const UNDO = /^\W*(?:(?:hey\s+)?figma[\s,]*)?(?:please\s+|bitte\s+)?(?:undo(?: that| this| it)?(?: please)?|rückgängig|mach (?:das |es )?(?:bitte )?rückgängig)\W*$/i;

// Whisper sometimes turns noise into "ke ke ke ke …". Drop such lines.
export function isGarbage(text) {
  const words = text.toLowerCase().match(/[\p{L}\p{N}']+/gu) || [];
  if (words.length < 8) return false;
  return new Set(words).size / words.length < 0.2;
}

// Pre-filter without a model: small talk with no design word never reaches
// the classifier. Kept generous on purpose: a false "maybe" only costs one
// classifier call, a false "no" loses a command.
export const DESIGN_WORDS = W([
  // English verbs and adjectives
  'add', 'create', 'make', 'draw', 'design', 'build', 'put', 'place', 'insert', 'generate', 'duplicate', 'copy', 'clone',
  'delete', 'remove', 'move', 'resize', 'rename', 'change', 'turn', 'swap', 'replace', 'align', 'center', 'arrange', 'group',
  'fade', 'pop', 'slide', 'bounce', 'spin', 'animat\\p{L}*', 'darker', 'lighter', 'bigger', 'smaller', 'wider', 'taller',
  'round(?:ed)?', 'bold', 'hide', 'unhide', 'lock', 'unlock', 'ungroup', 'layers?', 'instances?', 'auto ?layout', 'padding',
  'gap', 'spacing', 'bind', 'collections?', 'librar(?:y|ies)', 'dark mode', 'light mode',
  // colors
  'colou?rs?', 'red', 'blue', 'green', 'yellow', 'orange', 'purple', 'pink', 'black', 'white', 'gr[ae]y', 'dark', 'light',
  // things on a canvas
  'rectangles?', 'circles?', 'squares?', 'shapes?', 'frames?', 'buttons?', 'cards?', 'navbar', 'header', 'footer', 'sidebar',
  'icons?', 'text', 'title', 'headline', 'font', 'images?', 'logo', 'layout', 'grid', 'variables?', 'tokens?', 'styles?',
  'components?', 'variants?', 'variations?', 'pages?', 'screens?', 'dashboard', 'website', 'webpage', 'site', 'landing',
  'homepage', 'hero', 'section', 'shadcn', 'tailwind', 'figma', 'canvas',
  // German
  'webseite\\p{L}*', 'erstell\\p{L}*', 'mach\\p{L}*', 'füg\\p{L}*', 'zeichne\\p{L}*', 'lösch\\p{L}*', 'verschieb\\p{L}*',
  'änder\\p{L}*', 'farbe\\p{L}*', 'rot\\p{L}*', 'blau\\p{L}*', 'grün\\p{L}*', 'gelb\\p{L}*', 'schwarz\\p{L}*', 'weiß\\p{L}*',
  'rechteck\\p{L}*', 'kreis\\p{L}*', 'karte\\p{L}*', 'seite\\p{L}*', 'knopf\\p{L}*', 'größer', 'kleiner', 'dunkler', 'heller',
  'versteck\\p{L}*', 'blende\\p{L}*', 'sperr\\p{L}*', 'entsperr\\p{L}*', 'gruppier\\p{L}*', 'ebene\\p{L}*', 'bibliothek\\p{L}*',
  // numbers
  'eins', 'zwei', 'drei', 'vier', 'fünf', 'sechs', 'sieben', 'acht', 'neun', 'zehn',
  'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', '\\d+',
].join('|'));

// recent = earlier sentences, newest last. An unfinished earlier request
// ("can you please create") may continue in this sentence.
export function maybeDesign(text, recent = []) {
  if (DESIGN_WORDS.test(text)) return true;
  const prev = recent[recent.length - 1];
  return !!prev && DESIGN_WORDS.test(prev) && !/[.!?]\s*$/.test(prev);
}

// Wake-word commands skip the classifier, so a quick pattern sorts them.
export const looksSimple = (t) => t.length < 90 &&
  !/variation|variant|redesign|layout|landing|dashboard|page|site|webseite|hero|screen|component|style|cool|better|improve|creative|look|footer|header|navbar|pricing|animat|fade|stagger/i.test(t);

// Whole pages and screens get the strongest model: Sonnet's websites looked
// generic (Sil, 30.11.2026). Small edits to an existing page stay on Sonnet/Haiku.
export const looksBig = (t) => /\b(?:web\s?site|webseite|recreate|rebuild|nachbau\w*|localhost|https?:|www\.|\w+\.(?:com|de|io|dev|app)\b|landing\s?page|home\s?page|page for|app screen|screens?\b|dashboard|redesign|onboarding flow|pricing page|portfolio)/i.test(t) &&
  !/\b(?:bigger|smaller|darker|lighter|rename|move|delete|remove|hide|lock|undo|color of|font of)\b/i.test(t);

// ─── File switch by name ───
// Speech-to-text writes "Call Test 2" or "Call Test Two": number words become
// digits on both sides, so either spelling finds the tab.
const NUMS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eins: 1, zwei: 2, drei: 3, vier: 4, fünf: 5, sechs: 6, sieben: 7, acht: 8, neun: 9, zehn: 10 };
const NUM_WORD = W(Object.keys(NUMS).join('|'));
export const norm = (s) => s.toLowerCase().replace(new RegExp(NUM_WORD.source, 'giu'), (w) => NUMS[w.toLowerCase()])
  .normalize('NFKD').replace(/[^a-z0-9]/g, '');
export const SWITCH_HINT = W('file|datei|switch|wechsel\\p{L}*|go to|work in|arbeite\\p{L}*|open|öffne\\p{L}*');

// pages: [{ title, url, id }] of open Figma tabs. Returns the tab whose file
// name appears in the sentence (longest name wins), or null.
export function matchFileTab(text, pages) {
  if (!SWITCH_HINT.test(text)) return null;
  const said = norm(text);
  const hit = pages
    .filter((p) => /figma\.com\/(design|file)\//.test(p.url))
    .map((p) => ({ p, name: p.title.replace(/ [–-] Figma$/, '') }))
    .filter(({ name }) => norm(name).length >= 3 && said.includes(norm(name)))
    .sort((a, b) => norm(b.name).length - norm(a.name).length)[0];
  if (!hit) return null;
  return { ...hit.p, name: hit.name, key: hit.p.url.match(/(?:design|file)\/([^/?]+)/)[1] };
}

// "Delete everything" / "clear the canvas" / "lösch alles": in a call several
// people talk, so a vague wipe never runs. Checked on the user's own words,
// before the classifier can rewrite it into a list of concrete things.
const WIPE_VERB = W('clear|delete|remove|wipe|erase|reset|empty|start over|start from scratch|lösch\\p{L}*|entfern\\p{L}*|leer\\p{L}*|neu anfangen|von vorne');
const WIPE_ALL = W('everything|all|whole|entire|canvas|page|file|alles|ganze\\p{L}*|komplett|seite|start over|start from scratch|neu anfangen|von vorne');
const WIPE_TARGET = W('(?:all|alle) (?:the )?(?:\\p{L}+ )?(?:rectangles?|circles?|dots?|buttons?|cards?|squares?|shapes?|variations?|variants?|copies|duplicates|frames?|texts?|headlines?|kreise|punkte|karten|rechtecke|buttons|varianten|kopien)|you (?:just )?(?:made|created|added)|du (?:gerade )?(?:gemacht|erstellt)');
export const isWipeAll = (text) => WIPE_VERB.test(text) && WIPE_ALL.test(text) && !WIPE_TARGET.test(text);

// Language of a spoken command, for the answer: 'de' or 'en'. Haiku kept
// answering in German after one German command, even to English ones.
const GERMAN = W('und|der|die|das|ein|eine|einen|mach\\p{L}*|erstell\\p{L}*|füg\\p{L}*|bitte|jetzt|mit|auf|größer|kleiner|lösch\\p{L}*|änder\\p{L}*|zeig\\p{L}*|nicht|noch|auch|ist|sind|wie|was|dem|den|des|zu|im|ins|vom|zum|kannst|könntest|du|ich|wir|alle|alles|nach|vor|vorne|hinten|ganz|oben|unten|links|rechts|neben|über|unter|für|von|mal|doch|leg\\p{L}*|setz\\p{L}*|zieh\\p{L}*|gruppier\\p{L}*|versteck\\p{L}*|karte\\p{L}*|kreis\\p{L}*|rechteck\\p{L}*|farbe\\p{L}*|schrift\\p{L}*');
export function langOf(text) {
  if (/[äöüß]/i.test(text)) return 'de';
  const words = text.match(/[\p{L}]+/gu) || [];
  const de = words.filter((w) => GERMAN.test(w)).length;
  return de >= 2 || (de >= 1 && words.length <= 3) ? 'de' : 'en';
}

// Fast path: an unmistakable command skips the classifier (about 1.1 s).
// It must START with a design verb (optionally after "please", "can you",
// "let's" …) and name a design thing or a color. "Make sure you join" or
// "add me on LinkedIn" do not pass and still go to the classifier.
const LEAD = '^\\W*(?:(?:hey|ok(?:ay)?|so|hmm+|and|und|also|now|jetzt|bitte|please|can you|could you|kannst du|let\'?s|lass uns)[\\s,]+)*';
const VERB = '(?:add|create|make|swap|draw|design|build|put|insert|duplicate|delete|remove|move|resize|rename|change|turn|align|center|stack|fade|animate|mach\\p{L}*|erstell\\p{L}*|füg\\p{L}*|zeichne\\p{L}*|lösch\\p{L}*|entfern\\p{L}*|verschieb\\p{L}*|änder\\p{L}*|dupliziere?)';
const FAST_START = new RegExp(`${LEAD}${VERB}(?![\\p{L}])`, 'iu');
const THING = W('rectangles?|circles?|squares?|dots?|shapes?|frames?|buttons?|cards?|navbar|header|footer|sidebar|icons?|text|title|headline|images?|logo|grid|components?|them|it|that|this|those|these|rechteck\\p{L}*|kreis\\p{L}*|punkt\\p{L}*|karte\\p{L}*|knopf\\p{L}*|text\\p{L}*|überschrift\\p{L}*|bild\\p{L}*|sie|es|das|die|red|blue|green|yellow|orange|purple|pink|black|white|gr[ae]y|bigger|smaller|darker|lighter|rot\\p{L}*|blau\\p{L}*|grün\\p{L}*|gelb\\p{L}*|schwarz\\p{L}*|weiß\\p{L}*|größer|kleiner|dunkler|heller');
// Layer verbs ("hide", "lock" …) only with a real layer noun: "lock it in"
// or "show me your screen" are conversation, not commands.
const LAYER_START = new RegExp(`${LEAD}(?:hide|unhide|lock|unlock|group|ungroup|versteck\\p{L}*|blende\\p{L}*|sperr\\p{L}*|entsperr\\p{L}*|gruppier\\p{L}*)(?![\\p{L}])`, 'iu');
const LAYER_THING = W('layers?|ebene\\p{L}*|groups?|gruppe\\p{L}*|frames?|cards?|buttons?|texts?|titles?|headlines?|images?|icons?|rectangles?|circles?|shapes?|navbar|header|footer|sidebar|sections?|components?|instances?|karte\\p{L}*|bild\\p{L}*|rechteck\\p{L}*|kreis\\p{L}*');
export const isClearCommand = (text) => text.length < 160 &&
  ((FAST_START.test(text) && THING.test(text)) || (LAYER_START.test(text) && LAYER_THING.test(text)));

// ─── Create a new file / open a file that is not open yet ───
// Both run `figma-cli new` / `figma-cli open`. The sentence must START with
// the verb (after the wake word and fillers): "We should create a new file
// structure" or "I opened a file yesterday" are conversation.
const FILLER = /^(?:(?:hey|ok(?:ay)?|so|and|und|now|jetzt|also|bitte|please|can you|could you|kannst du|könntest du|let'?s|lass uns|mal)[\s,]+)*/iu;
function commandBody(text) {
  const m = text.match(WAKE);
  const woke = !!m;
  let body = woke ? text.slice(m.index + m[0].length) : text;
  body = body.replace(/^[\s,.:;!?-]+/, '').replace(FILLER, '').replace(/[\s.!?]+$/u, '').trim();
  return { woke, body };
}
const unquote = (s) => s.replace(/^["'„“”‚‘’]+|["'„“”‚‘’]+$/gu, '').trim();
// Speech recognition puts commas anywhere: "call it, Acme Website".
const NAME_KEY = /^(?:called|named|titled|with the name|namens|mit (?:dem )?namen|(?:(?:and|und)\s+)?(?:call|name|nenn\p{L}*)\s+(?:it|that|sie|die|es)(?:\s+mal)?)[\s,:;]+/iu;

const NEW_TAIL = /[\s,]*(?:(?:and|und)\s+(?:then\s+)?(?:open|switch to|go to|show|öffne|zeig\p{L}*)\s+(?:it|me it|sie|die)(?:\s+(?:for me|mir))?|(?:and|und)\s+(?:mach|mache)\s+(?:sie|die)\s+auf|for me|please|bitte|right now|now|jetzt)[\s.,!?]*$/iu;

export function parseNewFile(text) {
  const { body } = commandBody(text);
  const m = body.replace(/^(?:can|could|would) you\s+(?:please\s+)?/iu, '').match(/^(?:(?:create|make|start|open|add|erstell\p{L}*|mach\p{L}*|leg\p{L}*|öffne\p{L}*)\s+(?:mal\s+)?(?:(?:a|an|ein|eine|einen)\s+)?)?(?:new|neue[nrs]?)\s+(?:figma\s+|design\s+)?(?:file|datei)(?=$|[\s.,!?"'„“])(.*)$/iu);
  if (!m) return null;
  let rest = m[1].replace(/^[\s,]+/, '').replace(/^(?:in|on|im)\s+figma(?![\p{L}])[\s,]*/iu, '').replace(/\s+an$/iu, '').trim();
  // Spoken tails that add nothing: "and open it", "please", "for me", "bitte".
  let prev;
  do { prev = rest; rest = rest.replace(NEW_TAIL, '').trim(); } while (rest !== prev);
  let name = '';
  if (NAME_KEY.test(rest)) name = unquote(rest.replace(NAME_KEY, '').replace(/[\s,]+$/, ''));
  else if (/^["'„“]/.test(rest)) name = unquote(rest);
  else if (rest) return null; // "a new file structure", "a new file for …": not a plain create
  // speech recognition writes "acme website": a file name starts with a capital
  if (name) name = name.charAt(0).toUpperCase() + name.slice(1);
  return { name };
}

export function parseOpenFile(text) {
  const { woke, body } = commandBody(text);
  const m = body.match(/^(open|öffne\p{L}*|switch (?:back )?to|go (?:back )?to|wechsel\p{L}* (?:mal )?(?:zu|zur|in|nach)|geh\p{L}* (?:mal )?(?:zu|zur|in))\s+(?:mal\s+)?(.+)$/iu);
  if (!m) return null;
  let rest = m[2];
  if (/(?<![\p{L}])(?:new|neue[nrs]?)(?![\p{L}])/iu.test(rest)) return null;
  const hasFile = /(?<![\p{L}])(?:file|datei)(?![\p{L}])/iu.test(rest);
  // "open X" after the wake word is enough; "switch to X" always needs the word file.
  if (!hasFile && !(woke && /^(?:open|öffne)/iu.test(m[1]))) return null;
  rest = rest.replace(/^(?:the|die|das|den|der)\s+/iu, '').replace(/^(?:file|datei)\s+/iu, '')
    .replace(NAME_KEY, '').replace(/\s+(?:file|datei)$/iu, '');
  const name = unquote(rest.replace(/^[\s,]+|[\s,]+$/g, ''));
  if (!name || name.split(/\s+/).length > 6) return null;
  // "open the file", "open it", "open this one": no name to look up. Matching
  // "file" against the file list opened whatever had "file" in its name.
  if (/^(?:(?:the|this|that|my|our|a|die|das|diese\p{L}*)\s+)?(?:file|datei|figma|it|this|that|one|this one|that one|es|sie)$/iu.test(name)) return { name: '', vague: true };
  return { name };
}

// ─── Rename the open file: "rename the file to X" ───
// Needs the word file/Datei: "rename the button to Save" is a layer and goes
// to the agent.
const RENAME_TAIL = /[\s,]*(?:for me|please|bitte|right now|now|jetzt)[\s.,!?]*$/iu;
export function parseRenameFile(text) {
  const { body } = commandBody(text);
  const b = body.replace(/^(?:can|could|would) you\s+(?:please\s+)?/iu, '');
  const m = b.match(/^(?:rename|call|name|retitle)\s+(?:the|this|our|my)\s+(?:figma\s+|design\s+)?file\s+(?:to\s+|as\s+|into\s+)?(.+)$/iu)
    || b.match(/^(?:change|set)\s+(?:the|this)\s+file(?:'s)?\s*name\s+to\s+(.+)$/iu)
    || b.match(/^(?:benenn\p{L}*|nenn\p{L}*)\s+(?:die|diese)\s+datei\s+(?:um\s+)?(?:in\s+|zu\s+)?(.+)$/iu);
  if (!m) return null;
  let rest = m[1];
  let prev;
  do { prev = rest; rest = rest.replace(RENAME_TAIL, '').trim(); } while (rest !== prev);
  const name = unquote(rest.replace(/[\s.!?]+$/u, ''));
  if (!name || name.split(/\s+/).length > 6) return null;
  return { name };
}
