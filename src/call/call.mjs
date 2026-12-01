#!/usr/bin/env node
/**
 * Call mode (experimental): design in Figma while you talk in a call.
 *
 * Listens to the mic all the time, transcribes locally and only acts on
 * sentences that start with the wake word "Figma". No spoken replies, so
 * nothing leaks into Zoom or Google Meet. Status goes to this terminal.
 *
 * Started by `figma-cli call` (src/commands/call.js), which sets up the voice first.
 *   --mic <index or name>   another mic than the Mac's default
 *   --text                  type commands, no mic (test)
 *   --auto                  no wake word needed, Haiku decides (figma-cli call default)
 *   --file <key or name>    pin the Figma file
 *   --dry                   show commands, draw nothing
 *   --audio <file.wav>      play a 16 kHz mono recording instead of the mic (test)
 *
 * Everything runs through `claude -p` with your Claude login (monthly plan).
 * No API key and no API credits. ANTHROPIC_API_KEY is removed from the env
 * of every claude call so it can never fall back to API billing.
 *
 * Env: CALL_MODEL, CALL_CLASSIFIER_MODEL, CALL_WHISPER_MODEL, CALL_LANG, CALL_WAKE (regex)
 */
import { spawn, execSync, execFileSync, execFile } from 'node:child_process';
import { createInterface } from 'node:readline';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { tmpdir, homedir } from 'node:os';
import { realpathSync, readFileSync } from 'node:fs';
import { VOICE_PY, voiceEnv } from './setup.js';
import { WAKE, UNDO, isWipeAll, langOf, isClearCommand, isGarbage, maybeDesign as maybeDesignIn, looksSimple, looksBig, matchFileTab, parseNewFile, parseOpenFile, parseRenameFile } from './lib.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(__dirname, '../..');
const DESIGN_MODEL = process.env.CALL_MODEL || 'sonnet';      // complex jobs
const SIMPLE_MODEL = process.env.CALL_SIMPLE_MODEL || 'haiku'; // simple jobs: faster, less usage
const BIG_MODEL = process.env.CALL_BIG_MODEL || 'opus';        // websites and whole screens: best design quality

// A `figma-cli` launcher for the agent's shell that runs THIS copy of the
// CLI, so call mode works no matter how (or whether) figma-cli is on PATH.
const SHIM_DIR = resolve(realpathSync(tmpdir()), 'figma-call-bin');

// Env for every claude call: never an API key, so it always bills the plan.
const planEnv = () => {
  // recreate-url, styleguide --dark and dark-mode run for minutes: the
  // agent's shell must not kill them at the default 2 minutes
  const e = { ...process.env, MAX_THINKING_TOKENS: '0', BASH_DEFAULT_TIMEOUT_MS: '600000', BASH_MAX_TIMEOUT_MS: '600000', PATH: `${SHIM_DIR}:${process.env.PATH || ''}` };
  delete e.ANTHROPIC_API_KEY; delete e.ANTHROPIC_AUTH_TOKEN;
  return e;
};

// Run claude -p and return its parsed JSON result.
function claude(argv, prompt, { cwd } = {}) {
  return new Promise((res, rej) => {
    const p = spawn('claude', ['-p', '--output-format', 'json', ...argv, prompt], { cwd, env: planEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => {
      try {
        const j = JSON.parse(out);
        if (j.is_error) return rej(new Error(j.result || 'claude error'));
        res(j);
      } catch { rej(new Error(`claude exited ${code}: ${(err || out).slice(0, 300)}`)); }
    });
  });
}

// A claude process that stays alive between messages (stream-json in and out).
// Saves the ~1.5 s process start of every `claude -p` call. The model can be
// switched per message with a set_model control request.
class LiveClaude {
  constructor(argv, { cwd, maxTurns = Infinity, onTool } = {}) {
    this.argv = argv; this.cwd = cwd; this.maxTurns = maxTurns; this.onTool = onTool;
    this.p = null; this.waiters = []; this.turns = 0; this.model = null; this.queue = Promise.resolve();
  }
  start() {
    this.p = spawn('claude', ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', ...this.argv],
      { cwd: this.cwd, env: planEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
    this.turns = 0;
    const mi = this.argv.indexOf('--model');
    this.model = mi >= 0 ? this.argv[mi + 1] : null; // started with this model, no set_model needed
    let err = '';
    this.p.stderr.on('data', (d) => { err = (err + d).slice(-500); });
    // Waiters belong to ONE process: when an old process exits after a
    // restart it must not reject the new process's waiters (lost a command once).
    const waiters = this.waiters = [];
    createInterface({ input: this.p.stdout }).on('line', (l) => {
      let d; try { d = JSON.parse(l); } catch { return; }
      if (d.type === 'result' || d.type === 'control_response') waiters.shift()?.res(d);
      else if (d.type === 'assistant' && this.onTool) {
        for (const c of d.message?.content || []) if (c.type === 'tool_use') this.onTool(c);
      }
    });
    const p = this.p;
    p.on('close', (code) => {
      if (this.p === p) this.p = null;
      for (const w of waiters.splice(0)) w.rej(new Error(`claude stopped (${code}) ${err.trim()}`));
    });
  }
  send(obj) {
    if (!this.p) this.start();
    return new Promise((res, rej) => { this.waiters.push({ res, rej }); this.p.stdin.write(JSON.stringify(obj) + '\n'); });
  }
  // One message at a time per process.
  ask(text, model) {
    const run = async () => {
      if (this.p && this.turns >= this.maxTurns) this.stop();
      if (!this.p) this.start();
      if (model && model !== this.model) {
        await this.send({ type: 'control_request', request_id: randomUUID(), request: { subtype: 'set_model', model } });
        this.model = model;
      }
      const r = await this.send({ type: 'user', message: { role: 'user', content: text } });
      this.turns++;
      if (r.is_error) throw new Error(r.result || 'claude error');
      return r.result;
    };
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => {});
    return next;
  }
  // Start the process and run one tiny turn, so the first real command does
  // not pay for the start (measured: first command 10 s, later ones 4-6 s).
  warm() {
    if (this.p || this.warming) return this.warming;
    this.warming = this.ask('Reply with OK only. Do not run any tool.').catch(() => {}).finally(() => { this.warming = null; });
    return this.warming;
  }
  stop() { if (this.p) { const p = this.p; this.p = null; p.stdin.end(); p.kill(); } }
}

const PY = process.env.CALL_PYTHON || VOICE_PY;
const FOLLOW_UP_MS = 8000; // "Figma." alone, then the command in the next sentence

const gray = (s) => `\x1b[90m${s}\x1b[0m`;
const cyan = (s) => `\x1b[36m${s}\x1b[0m`;
const green = (s) => `\x1b[32m${s}\x1b[0m`;
const red = (s) => `\x1b[31m${s}\x1b[0m`;
const yellow = (s) => `\x1b[33m${s}\x1b[0m`;
const ts = () => new Date().toTimeString().slice(0, 8);

const args = process.argv.slice(2);

// One call mode at a time. Every running copy hears the mic, so two windows
// ran every request twice and fought over the Figma connection ("fetch
// failed", a website built and removed again). A new start stops the old one.
{
  const { mkdirSync, writeFileSync, readFileSync: readF, rmSync } = await import('node:fs');
  const pidFile = `${homedir()}/.figma-ds-cli/call.pid`;
  try {
    const old = Number(readF(pidFile, 'utf-8'));
    if (old && old !== process.pid) {
      let cmd = '';
      try { cmd = execFileSync('ps', ['-o', 'command=', '-p', String(old)], { encoding: 'utf-8' }); } catch {}
      if (cmd.includes('call.mjs')) {
        process.kill(old, 'SIGINT');
        console.log(yellow('Stopped call mode in the other window. Only one can listen at a time.'));
      }
    }
  } catch {}
  mkdirSync(`${homedir()}/.figma-ds-cli`, { recursive: true });
  writeFileSync(pidFile, String(process.pid));
  process.on('exit', () => { try { if (Number(readF(pidFile, 'utf-8')) === process.pid) rmSync(pidFile); } catch {} });
}

// --file <name or file key>: pin every command to one open Figma file.
// Without it, every command goes to the Figma file that is visible in Chrome.
const FIXED_FILE = args.includes('--file');
if (FIXED_FILE) {
  const want = args[args.indexOf('--file') + 1];
  if (!want || want.startsWith('--')) { console.log(red('--file needs a file key or name')); process.exit(1); }
  process.env.FIGMA_FILE = want;
  const cli = resolve(__dirname, '../../src/index.js');
  let bound;
  try {
    bound = execSync(`node "${cli}" eval 'figma.root.name + " (" + figma.fileKey + ")"'`, { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim().split('\n').pop();
  } catch (err) { bound = String(err.stdout || err.stderr || err.message).trim().split('\n').pop(); }
  // Stop right here when the pinned file is not open: every command would fail.
  if (!/\(([^)]+)\)$/.test(bound) || /✗|No open Figma file|No Figma design file/.test(bound)) {
    console.log(red(`Figma file "${want}" is not open. ${bound.replace(/^✗\s*/, '')}`));
    process.exit(1);
  }
  console.log(`Figma file: ${bound}`);
}
// Refuse to start unless claude is logged in with the plan (not an API key).
try {
  const auth = JSON.parse(execSync('claude auth status', { env: planEnv(), encoding: 'utf-8' }));
  if (!auth.loggedIn || auth.authMethod !== 'claude.ai') throw new Error(`auth is ${auth.authMethod}`);
} catch (err) {
  console.log(red('Call mode uses your Claude subscription through Claude Code. Open Claude Code, sign in with your Claude account and start call mode again.'));
  if (process.env.CALL_DEBUG) console.log(gray(err.message));
  process.exit(1);
}

// ─── Follow the open file: the visible Figma tab in the debug browser ───
const CDP = `http://localhost:${process.env.FIGMA_CDP_PORT || 9222}`;
async function visibleFigmaFile() {
  const { default: WebSocket } = await import('ws');
  const pages = (await (await fetch(`${CDP}/json`)).json())
    .filter((p) => p.type === 'page' && /figma\.com\/(design|file)\//.test(p.url));
  if (!pages.length) return null;
  for (const p of pages) {
    const state = await new Promise((res) => {
      const ws = new WebSocket(p.webSocketDebuggerUrl);
      const t = setTimeout(() => { ws.terminate(); res(null); }, 1500);
      ws.on('open', () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: 'document.visibilityState', returnByValue: true } })));
      ws.on('message', (m) => { clearTimeout(t); res(JSON.parse(m).result?.result?.value); ws.close(); });
      ws.on('error', () => { clearTimeout(t); res(null); });
    });
    if (state === 'visible') return { key: p.url.match(/(?:design|file)\/([^/?]+)/)[1], title: p.title };
  }
  const p = pages[0];
  return { key: p.url.match(/(?:design|file)\/([^/?]+)/)[1], title: p.title };
}

const CLI = resolve(REPO, 'src/index.js');
const boundKey = () => {
  try {
    return execSync(`node "${CLI}" eval 'figma.fileKey'`, { env: process.env, encoding: 'utf-8', timeout: 20000 }).trim().split('\n').pop();
  } catch { return null; }
};

// Reloading a figma.com tab makes Figma hand the file to the desktop app when
// "Open links in desktop app" is on. Call mode must stay in Chrome, so a Figma
// app that was not running before the reload gets quit again.
const figmaAppRunning = () => { try { execSync('pgrep -x Figma', { stdio: 'ignore' }); return true; } catch { return false; } };
function quitFigmaAppIfNew(wasRunning) {
  if (wasRunning || !figmaAppRunning()) return;
  try { execSync(`osascript -e 'quit app "Figma"'`, { stdio: 'ignore', timeout: 10000 }); } catch {}
  console.log(`${ts()} ${gray('closed the Figma app that the reload opened (call mode stays in Chrome)')}`);
}

async function reloadTab(key) {
  const { default: WebSocket } = await import('ws');
  const p = (await (await fetch(`${CDP}/json`)).json()).find((x) => x.type === 'page' && x.url.includes(key));
  if (!p) return;
  const appWasRunning = figmaAppRunning();
  const watch = setInterval(() => quitFigmaAppIfNew(appWasRunning), 1000);
  await new Promise((res) => {
    const ws = new WebSocket(p.webSocketDebuggerUrl);
    ws.on('open', () => ws.send(JSON.stringify({ id: 1, method: 'Page.reload', params: {} })));
    ws.on('message', () => { ws.close(); res(); });
    ws.on('error', res);
  });
  await new Promise((r) => setTimeout(r, 10000)); // Figma needs a moment to load
  clearInterval(watch);
  quitFigmaAppIfNew(appWasRunning);
}

// Make sure figma-cli really talks to this file. Opening another file in the
// same tab can leave the daemon on the old file: restart it, then reload the tab.
async function ensureBound(key) {
  if (boundKey() === key) return;
  console.log(`${ts()} ${gray('reconnecting to the open file…')}`);
  try { execSync(`node "${CLI}" daemon stop`, { stdio: 'ignore', timeout: 15000 }); } catch {}
  if (boundKey() === key) return;
  await reloadTab(key);
  try { execSync(`node "${CLI}" daemon stop`, { stdio: 'ignore', timeout: 15000 }); } catch {}
  if (boundKey() !== key) throw new Error(`could not connect to the open Figma file (${key})`);
}

let currentKey = null;
async function followOpenFile() {
  if (FIXED_FILE) return;
  const f = await visibleFigmaFile().catch(() => null);
  if (!f) throw new Error('No Figma design file open in the browser');
  process.env.FIGMA_FILE = f.key;
  if (f.key !== currentKey) {
    currentKey = f.key;
    console.log(`${ts()} ${gray(`Figma file: ${f.title.replace(/ – Figma$/, '')} (${f.key})`)}`);
  }
  await ensureBound(f.key);
}

// ─── Switch files by name: "work in the CLI-Test file" ───
// Looks for an open Figma tab whose name appears in the sentence and brings
// that tab to the front. Call mode follows the visible tab, so every later
// command goes to that file.
async function trySwitchFile(text) {
  let pages;
  try { pages = (await (await fetch(`${CDP}/json`)).json()).filter((p) => p.type === 'page'); } catch { return false; }
  const hit = matchFileTab(text, pages);
  if (!hit) return false;
  await idle();
  const key = hit.key;
  // With --file the pin is only the start file: a spoken switch moves it.
  if (FIXED_FILE) {
    if (key === process.env.FIGMA_FILE) { console.log(`${ts()} ${gray(text)} ${cyan(`→ already in ${hit.name}`)}`); return true; }
    try { await fetch(`${CDP}/json/activate/${hit.id}`); } catch {}
    console.log(`${ts()} ${gray(text)} ${cyan(`→ switched to ${hit.name}`)}`);
    if (!DRY) {
      process.env.FIGMA_FILE = key;
      await ensureBound(key).catch((err) => console.log(`${ts()} ${red('✗ ' + err.message)}`));
      agentFor(key).warm();
    }
    return true;
  }
  if (key === currentKey) { console.log(`${ts()} ${gray(text)} ${cyan(`→ already in ${hit.name}`)}`); return true; }
  try { await fetch(`${CDP}/json/activate/${hit.id}`); } catch {}
  console.log(`${ts()} ${gray(text)} ${cyan(`→ switched to ${hit.name}`)}`);
  if (!DRY) {
    await followOpenFile().catch((err) => console.log(`${ts()} ${red('✗ ' + err.message)}`));
    agentFor(currentKey).warm();
  }
  return true;
}


// A file switch must not overtake a design job that is still queued: the job
// would land in the new file. Wait for the queue first.
async function idle() { while (busy || jobs.length) await new Promise((r) => setTimeout(r, 200)); }

// ─── New file / open a file that is not open yet ───
// `figma-cli new` and `figma-cli open` do the browser work and bring the tab
// to the front; call mode then binds to it like after a spoken switch.
const runCli = (args) => new Promise((res) => {
  execFile('node', [CLI, ...args, '--json'], { env: process.env, encoding: 'utf-8', timeout: 90000 }, (err, stdout, stderr) => {
    const line = String(stdout || '').trim().split('\n').pop();
    try { return res(JSON.parse(line)); } catch {}
    res({ ok: false, error: String(stderr || err?.message || 'no answer').replace(/\u001b\[[0-9;]*m/g, '').replace(/^✗ /, '').trim() });
  });
});

async function bindTo(key) {
  if (FIXED_FILE) {
    process.env.FIGMA_FILE = key;
    await ensureBound(key).catch((err) => console.log(`${ts()} ${red('✗ ' + err.message)}`));
    agentFor(key).warm();
  } else {
    await followOpenFile().catch((err) => console.log(`${ts()} ${red('✗ ' + err.message)}`));
    agentFor(currentKey).warm();
  }
}

// A follow-up like "and then open it" comes back from the classifier as the
// whole request again. The file is already open, so do not make a second one.
let lastCreated = { name: null, at: 0 };

async function tryNewFile(text) {
  const nf = parseNewFile(text);
  if (!nf) return false;
  const label = nf.name ? `"${nf.name}"` : 'an untitled file';
  if (nf.name && lastCreated.name === nf.name.toLowerCase() && Date.now() - lastCreated.at < 120000) {
    console.log(`${ts()} ${gray(text)} ${cyan(`→ ${label} is already created and open`)}`);
    return true;
  }
  if (DRY) { console.log(`${ts()} ${gray(text)} ${cyan(`→ would create ${label}`)}`); return true; }
  await idle();
  console.log(`${ts()} ${gray(text)} ${cyan(`→ creating ${label}…`)}`);
  const r = await runCli(nf.name ? ['new', nf.name] : ['new']);
  if (!r.ok) { console.log(`${ts()} ${red('✗ ' + r.error)}`); return true; }
  console.log(`${ts()} ${green('✓')} created "${r.name}" in your drafts`);
  lastCreated = { name: (nf.name || r.name || '').toLowerCase(), at: Date.now() };
  await bindTo(r.key);
  return true;
}

async function tryRenameFile(text) {
  const rf = parseRenameFile(text);
  if (!rf) return false;
  if (DRY) { console.log(`${ts()} ${gray(text)} ${cyan(`→ would rename the file to "${rf.name}"`)}`); return true; }
  const key = FIXED_FILE ? process.env.FIGMA_FILE : currentKey;
  if (!key) { console.log(`${ts()} ${gray(text)} ${red('✗ no Figma file is open')}`); return true; }
  await idle();
  console.log(`${ts()} ${gray(text)} ${cyan(`→ renaming the file to "${rf.name}"…`)}`);
  const r = await runCli(['rename-file', rf.name, '--key', key]);
  if (!r.ok) { console.log(`${ts()} ${red('✗ ' + r.error)}`); return true; }
  console.log(`${ts()} ${green('✓')} renamed to "${r.name}"`);
  // The tab reloaded: make sure the daemon talks to the fresh page.
  await bindTo(r.key);
  return true;
}

async function tryOpenFile(text) {
  const of = parseOpenFile(text);
  if (!of) return false;
  if (of.vague) {
    // no name: never guess, a guess opened an unrelated file
    console.log(`${ts()} ${gray(text)} ${cyan('→ which file? Say its name, like "open the file Landing Page"')}`);
    return true;
  }
  if (DRY) { console.log(`${ts()} ${gray(text)} ${cyan(`→ would open "${of.name}"`)}`); return true; }
  await idle();
  const r = await runCli(['open', of.name]);
  if (!r.ok) {
    console.log(`${ts()} ${gray(text)} ${red('✗ ' + r.error)}`);
    return true;
  }
  console.log(`${ts()} ${gray(text)} ${cyan(`→ ${r.state} ${r.name}`)}`);
  await bindTo(r.key);
  return true;
}

// ─── Design runner: one live Claude process per Figma file ───
// A new file gets a new process, so nothing the agent learned about the old
// file (names, ids, "work in file X") carries over.
//
// The agent runs in its own folder OUTSIDE the home folder. Claude Code loads
// every CLAUDE.md from the working folder upwards, so inside ~/ it would read
// the user's private ~/CLAUDE.md plus the 44 KB repo CLAUDE.md. Here it only
// gets the lean figma-cli agent rules (src/lib/agent-rules.js) and the call
// mode rules below: less usage per command, and nothing private in the prompt.
const CLI_ENTRY = resolve(REPO, 'src/index.js');
// No shell: code with newlines or quotes reaches eval unchanged.
const figmaCli = (...a) => execFileSync('node', [CLI_ENTRY, ...a], { env: process.env, encoding: 'utf-8', timeout: 15000 }).trim();

// Call mode's own reads and selections go straight to the daemon over HTTP
// (a few ms) instead of starting the CLI (about 100 ms each). Only when the
// daemon is bound to the target file; otherwise the CLI rebinds it.
const DAEMON = `http://127.0.0.1:${process.env.DAEMON_PORT || 3456}`;
const daemonToken = () => { try { return readFileSync(`${homedir()}/.figma-ds-cli/.daemon-token`, 'utf-8').trim(); } catch { return null; } };
async function figmaEval(code) {
  const key = FIXED_FILE ? process.env.FIGMA_FILE : currentKey;
  try {
    const token = daemonToken();
    const h = await (await fetch(`${DAEMON}/health`, { headers: token ? { 'X-Daemon-Token': token } : {}, signal: AbortSignal.timeout(1000) })).json();
    if (token && key && String(h.fileUrl || '').includes(key)) {
      const r = await (await fetch(`${DAEMON}/exec`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Daemon-Token': token }, body: JSON.stringify({ action: 'eval', code }), signal: AbortSignal.timeout(15000) })).json();
      if (r.error) throw new Error(r.error);
      return r.result;
    }
  } catch {}
  const out = figmaCli('eval', code).split('\n').pop();
  try { return JSON.parse(out); } catch { return out; }
}
// os.tmpdir() is outside the home folder on macOS (/var/folders/…) and Linux (/tmp).
const AGENT_DIR = resolve(realpathSync(tmpdir()), 'figma-call-agent');
const DESIGN_RULES = `# Call mode

You are in CALL MODE: the user is talking in a video call and you design in Figma for them.
You CAN edit the open Figma file: run the \`figma-cli\` command with the Bash tool. It is installed and already connected. There is no MCP server and you need none.
Everything you need is in this file. Do not run ls, do not read other files, do not explore. Go straight to the figma-cli command. FIGMA_FILE is already set in the env, so every command hits the right file.
Work ONLY in that file. Never set or change FIGMA_FILE, never pick another file, never script the browser or Chrome yourself. Call mode switches files for the user. If the user asks to create or open a file, answer only: Say "Figma, create a new file called <name>", "Figma, open the file <name>" or "Figma, rename the file to <name>". For anything else outside this file or the canvas, say in one sentence that you cannot do it.
Be fast: as few tool calls as possible (ideally one read, one write), no explanations, no questions.
Every message starts with a short overview of the canvas (top-level nodes with id, size and position, and the selection). Use it instead of reading the canvas again. "it", "that" and "them" usually mean the selection or the last thing you made.
Every eval ends with a return of what it changed (e.g. return {changed: 3, names: [...]}), so its output proves the change. Never tell the user that something is unconfirmed: check the returned value instead.
Big JSX (websites, screens) goes into ONE Write to ./<name>.jsx (your current folder, nothing else is writable), then figma-cli render --file ./<name>.jsx. Never write the same JSX twice. Longer eval scripts: Write ./<name>.js, then figma-cli eval --file ./<name>.js.
Do not polish afterwards with extra eval calls unless the render output shows a real problem. Shell redirects like cat > file are blocked.
When the user names a number ("four variations"), make exactly that many.
"N cards / buttons / rectangles" = N separate top-level nodes, one render-batch call with N items. Never one wrapper frame holding them.
Create new nodes only with figma-cli render or render-batch, never with eval. eval is for reading and for changing existing nodes.
Exact syntax (copy it, every element is a JSX string):
  figma-cli render-batch '["<Frame name=\\"Box 1\\" w={120} h={120} bg=\\"#ef4444\\" rounded={8} />","<Frame name=\\"Box 2\\" w={120} h={120} bg=\\"#ef4444\\" rounded={8} />"]' --direction row
  Circle: <Ellipse name=\\"Dot\\" w={80} h={80} bg=\\"#facc15\\" />   Text: <Text size={18} weight=\\"bold\\" color=\\"#111\\">Hi</Text> (weight is a word: regular, medium, semibold, bold)
  Grid of N separate items ("12 dots in a grid"): render-batch puts them in ONE row or column, so follow it with one eval that sets x/y of the new ids into rows (e.g. 4 per row). Same turn, no extra reading.
  Big designs: one Write to ./x.jsx with <Frame …>…</Frame>, then figma-cli render --file ./x.jsx
Animation ("fade in", "slide in", "pop", "one after another", "animate"): use figma-cli motion, never prototype frames.
  figma-cli motion preset <id> fade-up   (presets: fade-in, fade-up, fade-down, slide-left, slide-right, pop, spin)
  figma-cli motion stagger <id,id,id> --preset fade-up --step 0.15   (one after another)
  figma-cli motion add <id> --field opacity --keys "0:0, 0.4:1:ease-out"   (custom keyframes)
Variables and tokens: figma-cli tokens preset shadcn (shadcn), figma-cli tokens tailwind, figma-cli var list, figma-cli var visualize (show colors on the canvas).
Color variables with modes (light/dark): create every color that carries text with a partner for the text on it (primary + on-primary, background + foreground) and bind the texts to the partner.
After switching a mode or changing fills under text, run figma-cli a11y contrast <id> in the same Bash call and fix every failing text before you answer. Check instances too (a button text inside the frame).
Grouping, wrapping or replacing nodes inside a frame keeps their place in the layer order: figma.group(nodes, parent, parent.children.indexOf(nodes[0])), and a replacement goes to the old index with parent.insertChild(index, node). Inside auto layout the order is the visual order.
Names repeat: an instance has the name of its component. "The button in the card" is the node INSIDE the card. Never move a component or component set into another frame (it is the master), use or move its instance instead.
Turning a node INSIDE a frame into a component set: the set goes on the page next to that frame, and an instance of the default variant takes the node's old place (same index) in the frame. The frame never loses the element.
Team library components ("the button from our library", "use the card from the IDS library"): figma-cli library use "<name>" [--from "<library>"] [--variant "size=large"] [--into <frameId>]. Run figma-cli library search "<word>" first only when the name is unclear.
Components: figma-cli node to-component <id> (one per node). Variant sets: figma-cli variants from <ids> --property State --values Default,Hover --name Button.
When you recolor or restyle a node whose name states the old look ("Red Rectangle 1"), rename it to match.
Variations of an existing frame: clone it and change colors, text styles or layout on the clones. Keep text readable (strong contrast).
Do NOT select or scroll to new nodes: call mode does that for you after your reply. Answer right after the last figma-cli command.
Figma runs in Google Chrome (Browser Mode). Never run daemon, connect or setup commands and never open the Figma app. If a command fails with a connection error, stop and say so in one sentence.
Never overlap new nodes with existing ones. Never delete nodes the user did not ask to delete.
Deleting: only what the user names ("the dots", "the red rectangles", "what you just made"). Several people talk in a call, so for "delete everything", "clear the canvas" or "start over" delete NOTHING and answer in one sentence which concrete things the user can name instead.
Websites and landing pages: build ONE desktop frame 1440 wide with auto layout sections stacked top to bottom (navbar, hero with headline and call to action, features, social proof or pricing, footer) in a single render call. Use real looking copy that fits the request, never lorem ipsum. Feature cards and lists get a real lucide icon that fits the text (<Icon name="lucide:wrench" size={24} color="#ea580c" />), never an empty circle or square as placeholder. No emojis. Give every text w="fill" inside fill parents so nothing clips. Cards side by side in one row get stretch={true} so they share one height. To rebuild an existing website 1:1 ("recreate", "rebuild", "copy", "nachbauen" a URL): run figma-cli recreate-url "<url>" and nothing else. It reads the live page in a hidden Chrome and builds every box, text style, icon, image and background in Figma itself, so never rebuild that page with render afterwards and never "improve" it. When it finishes, say in one sentence that the page is in Figma and name what it reported as left out. Only when the user wants a NEW design based on a site (a redesign, "in the style of", "like X but for Y"): run figma-cli read-url "<url>" --screenshot page.jpg, Read every screenshot it lists (page.jpg, page-2.jpg, ...), then build with render (same sections, the real copy, colors, fonts, radii and button styles from the outline; real lucide icons). The URL may be spoken ("localhost 3211" means http://localhost:3211, "example dot com" means https://example.com). If the user points to a URL written in the file, find it first with figma-cli find or a read-only eval over text nodes. Never invent copy, prices or numbers: use only text the outline or the screenshots show. Never use curl. Styleguide ("make a styleguide / style guide / design system from this page or frame"): run figma-cli styleguide "<frame name>" (add --dark when the user also wants dark mode). It creates color variables with Light and Dark mode, text styles and shadow styles from the frame, binds the frame to them and lays out the styleguide next to it, so never build a styleguide by hand with render. Dark mode ("show it in dark", "dark version", "dark mode for X"): run figma-cli dark-mode "<frame name>"; it puts a dark version next to the frame (for a page built by recreate-url it rebuilds the site in its own dark theme). To rebuild a website directly in its dark theme: figma-cli recreate-url "<url>" --theme dark. Without a frame name both commands use the selected frame.
End with ONE short sentence saying what you did, e.g. "I added three blue Kaufen buttons." Write that sentence in the language of the CURRENT request (German request -> German, English -> English). No lists, no notes about errors you worked around, never a description of the canvas. Only claim what the command output shows (sizes, counts, layout).
`;

async function prepareAgentDir() {
  const { mkdirSync, writeFileSync, readFileSync } = await import('node:fs');
  const { RULES_BODY } = await import(resolve(REPO, 'src/lib/agent-rules.js'));
  mkdirSync(AGENT_DIR, { recursive: true });
  mkdirSync(SHIM_DIR, { recursive: true });
  writeFileSync(`${SHIM_DIR}/figma-cli`, `#!/bin/sh\nexec "${process.execPath}" "${CLI_ENTRY}" "$@"\n`, { mode: 0o755 });
  // recipes.txt: phrase -> command mappings proven with local models (figmachat).
  // The agent goes straight to the right command instead of exploring.
  const recipes = readFileSync(resolve(__dirname, 'recipes.txt'), 'utf-8');
  writeFileSync(`${AGENT_DIR}/CLAUDE.md`, `${RULES_BODY}\n\n## Recipes\n\n${recipes}\n`);
}
await prepareAgentDir();

const DESIGN_ARGV = [
  '--model', DESIGN_MODEL, '--strict-mcp-config', '--disable-slash-commands',
  // Only these tools exist for the agent. Without this it spent 8 s on ToolSearch and ls.
  '--tools', 'Bash,Read,Write',
  // No user/project settings: their broad Bash allow rules would let the
  // agent run anything (it once scripted Chrome and set FIGMA_FILE itself).
  // Only the tools below are allowed, everything else is denied in -p mode.
  '--setting-sources', '',
  // No extended thinking: in the logs it cost 5-6 s per turn for simple canvas edits.
  '--settings', JSON.stringify({ alwaysThinkingEnabled: false }),
  // File writes only inside the agent folder (its cwd), Bash only for figma-cli.
  '--permission-mode', 'acceptEdits',
  '--allowedTools', 'Bash(figma-cli:*)', 'Read', 'Write',
  // Connection is handled by call mode itself. The agent must never restart,
  // reconnect or launch anything (that is how the Figma app popped up once).
  '--disallowedTools', 'Bash(figma-cli daemon:*)', 'Bash(figma-cli connect:*)', 'Bash(figma-cli setup:*)', 'Bash(open:*)',
  // Call mode rules in the system prompt (Haiku once ignored them in CLAUDE.md
  // and claimed it could not edit Figma). CLAUDE.md holds the figma-cli rules.
  '--append-system-prompt', DESIGN_RULES,
];
const agents = new Map(); // file key -> LiveClaude
// Live progress, so a long job never looks frozen: "… render", "… eval".
let lastActivity = Date.now();
function showTool(c) {
  lastActivity = Date.now();
  const cmd = c.input?.command || '';
  const what = c.name === 'Bash' ? (cmd.match(/figma-cli\s+([\w-]+)/)?.[1] || cmd.slice(0, 30)) : c.name === 'Write' ? 'writing the design' : c.name.toLowerCase();
  console.log(`${ts()} ${gray('  … ' + what)}`);
}
// Long sessions grow the context of every turn. Start fresh after 25 commands.
const agentFor = (key) => {
  if (!agents.has(key)) agents.set(key, new LiveClaude(DESIGN_ARGV, { cwd: AGENT_DIR, maxTurns: Number(process.env.CALL_MAX_TURNS) || 25, onTool: showTool }));
  return agents.get(key);
};

// Short canvas overview for the prompt: saves the agent a read turn and tells
// it what "it" and "that" refer to. One eval, about 0.2 s.
const CANVAS_JS = `(() => {
  const r = (n) => Math.round(n);
  const top = figma.currentPage.children.slice(-40).map(n => n.name + ' [' + n.id + '] ' + n.type + ' ' + r(n.width) + 'x' + r(n.height) + ' at ' + r(n.x) + ',' + r(n.y));
  const sel = figma.currentPage.selection.map(n => n.name + ' [' + n.id + ']');
  return 'Page "' + figma.currentPage.name + '", ' + figma.currentPage.children.length + ' top-level nodes' + (figma.currentPage.children.length > 40 ? ' (last 40 shown)' : '') + ':\\n' + top.join('\\n') + '\\nSelection: ' + (sel.join(', ') || 'none');
})()`;
async function canvasOverview() {
  try {
    return await figmaEval(CANVAS_JS);
  } catch { return '(canvas overview not available)'; }
}

const notes = []; // things call mode did on its own (undo), told to the agent with the next request
// Top-level node ids before and after each job: undo removes exactly what the
// last job added, whichever command (render or eval) the agent used.
const pageIds = async () => {
  try { const [page, ...ids] = await figmaEval('[figma.currentPage.id].concat(figma.currentPage.children.map(n => n.id))'); return { page, ids }; }
  catch { return null; }
};
const lastJob = new Map(); // file key -> { added: [ids], command }
const history = new Map(); // file key -> last 6 { command, answer }

const DEBUG = !!process.env.CALL_DEBUG;
async function runDesign(command, model = DESIGN_MODEL) {
  const t0 = Date.now();
  await followOpenFile();
  const key = FIXED_FILE ? process.env.FIGMA_FILE : currentKey;
  const note = notes.length ? `Since your last reply: ${notes.splice(0).join(' ')}\n\n` : '';
  const before = await pageIds();
  // A new process (first command or restart after maxTurns) knows nothing of
  // earlier requests: give it the last few, so "make them orange" still works.
  const agent = agentFor(key);
  const hist = history.get(key) || [];
  const fresh = !agent.p || agent.turns >= agent.maxTurns;
  const past = fresh && hist.length ? `Earlier in this call (newest last):\n${hist.map((h) => `- "${h.command}" -> ${h.answer}`).join('\n')}\n\n` : '';
  const prompt = `${past}${note}<canvas>\n${await canvasOverview()}\n</canvas>\n(Context only. Never repeat it in your answer.)\n\nRequest (do it now with figma-cli through Bash): ${command}\n${langOf(command) === 'de' ? 'Deine Antwort (ein Satz) MUSS auf Deutsch sein.' : 'Your one-sentence answer MUST be in English, even if earlier answers were German.'}`;
  const t1 = Date.now();
  // Claude's servers sometimes take a minute or two (measured: 131 s for one
  // red circle). Say so, so nobody in the call stares at a frozen screen.
  lastActivity = Date.now();
  let gap = 15000; // first notice after 15 s, then once a minute
  const slow = setInterval(() => {
    if (Date.now() - lastActivity < gap) return;
    lastActivity = Date.now(); gap = 60000;
    console.log(`${ts()} ${gray('  … still waiting for Claude (its servers are slow right now)')}`);
  }, 1000);
  const answer = await agent.ask(prompt, model).finally(() => clearInterval(slow));
  history.set(key, [...hist, { command, answer: String(answer || '').slice(0, 200) }].slice(-6));
  const t2 = Date.now();
  const after = await pageIds();
  if (before && after) {
    const known = new Set(before.ids);
    const added = before.page === after.page ? after.ids.filter((id) => !known.has(id)) : [];
    lastJob.set(key, { added, command });
    // Show the result: select what was added and bring it into view. Doing it
    // here saves the agent a whole model turn (about 1 s) per command.
    if (added.length) {
      try { await figmaEval(`(async () => { const ns = (await Promise.all(${JSON.stringify(added)}.map(i => figma.getNodeByIdAsync(i)))).filter(Boolean); figma.currentPage.selection = ns; figma.viewport.scrollAndZoomIntoView(ns); return ns.length; })()`); } catch {}
    }
  }
  if (DEBUG) console.log(gray(`  timing: prepare ${t1 - t0} ms, model ${t2 - t1} ms, finish ${Date.now() - t2} ms`));
  return answer;
}

// "undo" / "mach das rückgängig": if the last job added nodes, remove exactly
// those (no model, 0.2 s). If it only changed things, the agent reverts it.
async function runUndo() {
  const t0 = Date.now();
  const key = FIXED_FILE ? process.env.FIGMA_FILE : currentKey;
  const last = lastJob.get(key);
  if (!last) { console.log(`${ts()} ${gray('nothing to undo yet')}`); return; }
  lastJob.delete(key);
  if (!last.added.length) {
    // The last job changed existing nodes: let the agent put them back.
    jobs.unshift({ command: `Undo your last change exactly ("${last.command}"): put every node you changed back to how it was before. Do not remove or add anything else.`, model: SIMPLE_MODEL });
    return;
  }
  try {
    const code = `(async () => { const out = []; for (const id of ${JSON.stringify(last.added)}) { const n = await figma.getNodeByIdAsync(id); if (n && !n.removed) { out.push(n.name); n.remove(); } } return out; })()`;
    const removed = await figmaEval(code);
    notes.push(`The user said "undo", so call mode removed what your last request made: ${removed.join(', ')}.`);
    console.log(`${ts()} ${green('✓')} removed ${removed.join(', ')} ${gray(`(${((Date.now() - t0) / 1000).toFixed(1)} s)`)}`);
  } catch (err) { console.log(`${ts()} ${red('✗ undo failed: ' + (err.stderr || err.message).toString().trim().split('\n').pop())}`); }
}

// ─── Command queue: one design job at a time, in spoken order ───
const jobs = [];
let busy = false;

const DRY = args.includes('--dry'); // show what would run, draw nothing

let spokenAt = null; // wall clock when the current utterance ended (mic/audio mode)
function enqueue(command, level) {
  const model = looksBig(command) ? BIG_MODEL
    : (level || (looksSimple(command) ? 'simple' : 'complex')) === 'simple' ? SIMPLE_MODEL : DESIGN_MODEL;
  if (DRY) { console.log(`${ts()} ${cyan('▶ [dry] ' + command)} ${gray(model)}`); return; }
  jobs.push({ command, model, spokenAt });
  pump();
}

async function pump() {
  if (busy || jobs.length === 0) return;
  busy = true;
  const job = jobs.shift();
  if (job.undo) { await runUndo(); busy = false; return pump(); }
  const { command, model, spokenAt: said } = job;
  const t0 = Date.now();
  console.log(`${ts()} ${cyan('▶ ' + command)} ${gray(model)}`);
  try {
    const answer = await runDesign(command, model);
    const since = said ? `, ${((Date.now() - said) / 1000).toFixed(1)} s after you stopped talking` : '';
    console.log(`${ts()} ${green('✓')} ${answer || 'done'} ${gray(`(${((Date.now() - t0) / 1000).toFixed(1)} s${since})`)}`);
  } catch (err) {
    console.log(`${ts()} ${red('✗ ' + err.message)}`);
  }
  busy = false;
  pump();
}

// ─── Auto mode: a small model decides if a sentence is a design command ───
const AUTO = args.includes('--auto');
const CLASSIFIER_MODEL = process.env.CALL_CLASSIFIER_MODEL || 'haiku';
const recent = []; // last sentences of the conversation, for context

const CLASSIFIER_PROMPT = `You listen to one person's side of a video call. They are a designer who has a tool that draws in Figma. Most sentences are normal conversation and must be IGNORED.

Return DESIGN when the latest sentence asks for, proposes or suggests a CONCRETE action in Figma: create, change, move, recolor, delete, arrange or style something on the canvas, OR work with layers (hide, show, lock, unlock, group, rename, reorder, auto layout, padding, gap), variables, tokens, modes, colors, styles, components, instances, variants, libraries, pages or a design system (e.g. "add the shadcn variables", "show the colors", "make this a component", "hide the bio layer", "lock the card", "switch it to dark mode"). The phrasing does not matter: commands, "let's …", "how about we …", "can we …", "we could …" and "maybe add …" all count as long as it names what to draw or change. Examples: "Mach mal sechs Rechtecke", "Make the button bigger", "Let's put a navbar on top", "So how about we design five red rectangles?", "Can we make the card darker?", "Hmm, they should be blue".

Return IGNORE for: greetings, small talk, questions about the call or the other person, talking ABOUT design without naming a concrete thing ("today we want to design something", "I like rounded corners in general"), past events ("we built that in Figma last week"), plans for another day ("next week we do dark mode") and anything unclear.

A request is often split over two sentences ("Hey, can you please create" then "four new variations for speaker 1"). If the latest sentence continues an unfinished earlier one, combine them and keep every number and name from both. Only combine when the earlier sentence breaks off before naming what to do. A complete earlier request was already carried out: never repeat it in the new command.

Corrections ("no sorry, I meant green", "nein, lieber größer", "actually make it five") change what was JUST made. Write an edit of that result ("Make the four squares you just added green instead of purple."), never a new create. For a different count, say how many to add or remove.

Deleting: copy the user's target words exactly ("delete the buttons" stays "Delete the buttons."). Never add names of things from earlier sentences to a delete command, and never turn "clear everything" or "start over" into a list of things.

The sentences come from speech-to-text and contain mishearings. Read them by sound: "chat cn", "shad cn", "shit cn" = shadcn; "tailwind" may appear as "tail wind"; "Figma" may appear as "Vigma" or "Figmar". Write the corrected words into the command.

For DESIGN also rate the job: "simple" = a few basic shapes, text, colors, moving, resizing, deleting or one small property change ("add five rectangles", "make it blue", "move the card left"). "complex" = variations, redesigns, websites, landing pages, whole screens or components, anything about style or taste ("make it look cooler", "four new variations").

Write the command in the language the user spoke (German stays German, English stays English). Only fix mishearings.

Reply with JSON only: {"action":"DESIGN","level":"simple|complex","command":"<the instruction, self-contained, resolved with context>"} or {"action":"IGNORE"}`;

// Live classifier process. Every message carries its own context (earlier
// sentences), so the process restarts every 20 sentences to keep turns small.
const classifier = new LiveClaude([
  '--model', CLASSIFIER_MODEL, '--tools', '', '--strict-mcp-config', '--disable-slash-commands',
  '--no-session-persistence', '--setting-sources', '', '--system-prompt', CLASSIFIER_PROMPT,
], { cwd: AGENT_DIR, maxTurns: 20 });

async function classify(text) {
  const prompt = `Earlier sentences:\n${recent.map((s) => '- ' + s).join('\n') || '(none)'}\n\nLatest sentence:\n${text}`;
  const result = await classifier.ask(prompt);
  const json = (result || '').match(/\{[\s\S]*\}/);
  return json ? JSON.parse(json[0]) : { action: 'IGNORE' };
}

const maybeDesign = (text) => maybeDesignIn(text, recent);

// ─── Wake word handling ───
let armedUntil = 0;

async function onUtterance(text, meta = '') {
  if (isGarbage(text)) return;
  if (await tryNewFile(text)) return;
  if (await tryRenameFile(text)) return;
  if (await trySwitchFile(text)) return;
  if (await tryOpenFile(text)) return;
  // Undo waits in the queue: it must hit what the user saw last, not a job still running.
  if (isWipeAll(text)) {
    console.log(`${ts()} ${gray(text)} ${yellow('→ not deleting: say what to delete, e.g. "delete the buttons" or "delete what you just made"')}`);
    return;
  }
  if (UNDO.test(text)) { console.log(`${ts()} ${gray(text)} ${cyan('→ undo')}`); if (!DRY) { jobs.push({ undo: true }); pump(); } return; }
  const m = text.match(WAKE);
  if (m) {
    const command = text.slice(m.index + m[0].length).trim();
    if (command.replace(/[\s.,!?]/g, '').length > 2) return enqueue(command);
    armedUntil = Date.now() + FOLLOW_UP_MS;
    console.log(`${ts()} ${cyan('… listening for the command')}`);
    return;
  }
  if (Date.now() < armedUntil) {
    armedUntil = 0;
    return enqueue(text);
  }
  if (AUTO && !maybeDesign(text)) {
    recent.push(text);
    if (recent.length > 6) recent.shift();
  } else if (AUTO && isClearCommand(text) && !(recent.length && !/[.!?]\s*$/.test(recent[recent.length - 1]))) {
    // Unmistakable command: skip the classifier (about 1.1 s). The agent
    // resolves "them" / "it" from the canvas overview and the history.
    recent.push(text);
    if (recent.length > 6) recent.shift();
    console.log(`${ts()} ${gray(text)} ${cyan('→ design')}`);
    return enqueue(text);
  } else if (AUTO) {
    try {
      const tc = Date.now();
      const verdict = await classify(text);
      if (DEBUG) console.log(gray(`  timing: classifier ${Date.now() - tc} ms`));
      recent.push(text);
      if (recent.length > 6) recent.shift();
      if (verdict.action === 'DESIGN' && verdict.command) {
        // The classifier joins split sentences ("Create a new file …" + "and
        // then open it"). File requests never go to the agent: it cannot do them.
        if (await tryNewFile(verdict.command)) return;
        if (await tryRenameFile(verdict.command)) return;
        if (await tryOpenFile(verdict.command)) return;
        console.log(`${ts()} ${gray(text)} ${cyan('→ design')}`);
        return enqueue(verdict.command, verdict.level);
      }
    } catch (err) {
      console.log(`${ts()} ${red(err.message)}`);
    }
  }
  console.log(`${ts()} ${gray(text + meta)}`);
}

// Warm both processes while the user is still talking.
async function warmUp() {
  if (DRY) return;
  if (AUTO) classifier.warm();
  try {
    await followOpenFile();
    agentFor(FIXED_FILE ? process.env.FIGMA_FILE : currentKey).warm();
  } catch {}
}
const HOW = AUTO ? 'Talk normally, design requests are picked up by themselves.' : 'Start a sentence with "Figma" to design.';

// ─── Text mode (test without mic) ───
if (args.includes('--text')) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  console.log(`Text mode. Type sentences as if spoken. ${HOW}\n`);
  warmUp();
  let chain = Promise.resolve();
  rl.on('line', (line) => { chain = chain.then(() => onUtterance(line.trim())); });
  // Piped input (tests): when it ends, finish the queue, stop claude and exit.
  rl.on('close', async () => {
    await chain;
    while (busy || jobs.length) await new Promise((r) => setTimeout(r, 300));
    classifier.stop();
    for (const a of agents.values()) a.stop();
    process.exit(0);
  });
} else {
  // ─── Mic mode ───
  let mic = args.includes('--mic') ? args[args.indexOf('--mic') + 1] : '';
  // --audio <file>: play a recording instead of the mic (end-to-end tests).
  const AUDIO = args.includes('--audio') ? resolve(args[args.indexOf('--audio') + 1]) : null;
  if (AUDIO) { process.env.CALL_AUDIO_FILE = AUDIO; mic = ''; }
  console.log(gray('Starting the speech model…'));
  warmUp();
  const py = spawn(PY, [resolve(__dirname, 'listener.py'), mic], { env: { ...voiceEnv(), HF_HUB_OFFLINE: '1' }, stdio: ['ignore', 'pipe', 'inherit'] });
  let chain = Promise.resolve();
  createInterface({ input: py.stdout }).on('line', (line) => {
    let ev;
    try { ev = JSON.parse(line); } catch { return; }
    if (ev.type === 'ready') console.log(green(`\nListening on "${ev.mic}". ${HOW} Press Ctrl+C to stop.\n`));
    else if (ev.type === 'error' && ev.message === 'mic-blocked') {
      console.log(red('Your Mac blocks the microphone for this app. Open System Settings > Privacy & Security > Microphone, turn on your terminal app (or Claude), then start call mode again.'));
    }
    else if (ev.type === 'error' && AUDIO && /stream ended/.test(ev.message)) {
      // Recording finished: let the queue run out, then exit.
      chain.then(async () => {
        while (busy || jobs.length) await new Promise((r) => setTimeout(r, 300));
        classifier.stop(); for (const a of agents.values()) a.stop();
        process.exit(0);
      });
    }
    else if (ev.type === 'error') console.log(red(ev.message));
    else if (ev.type === 'utterance') chain = chain.then(() => { spokenAt = ev.ended_at || null; return onUtterance(ev.text, ` (${ev.transcribe_ms} ms)`); });
  });
  py.on('close', (code) => { if (AUDIO) return; console.log(red(`The speech model stopped (${code}). Start call mode again.`)); process.exit(1); });
  process.on('SIGINT', () => { py.kill('SIGINT'); process.exit(0); });
}
