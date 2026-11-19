#!/usr/bin/env node
/**
 * Call mode (private experiment): design in Figma while you talk in a call.
 *
 * Listens to the mic all the time, transcribes locally and only acts on
 * sentences that start with the wake word "Figma". No spoken replies, so
 * nothing leaks into Zoom or Google Meet. Status goes to this terminal.
 *
 *   node experiments/call-mode/call.mjs            # pick the mic
 *   node experiments/call-mode/call.mjs --mic 1    # mic index directly
 *   node experiments/call-mode/call.mjs --text     # type commands, no mic (test)
 *
 * Env: FIG_AGENT_MODEL, CALL_WHISPER_MODEL, CALL_LANG, CALL_WAKE (regex)
 */
import { spawn, execSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
process.env.FIG_AGENT_MODEL ||= 'claude-sonnet-5-5';

const { toolLoop } = await import('../../plugins/voice/index.js');
const { getKey } = await import('../../src/credentials.js');

const PY = process.env.CALL_PYTHON || `${process.env.HOME}/.local/pipx/venvs/mlx-whisper/bin/python`;
// Wake word only counts at the START of a sentence ("Figma, …" / "Hey Figma …").
// "We built it in Figma" or "Today we want to design something" never trigger.
const WAKE = new RegExp(process.env.CALL_WAKE ||
  '(?:^|[.!?]\\s+)\\W*(?:(?:hey|okay|ok|hi)[\\s,]+)?(?:f|v|ph)[iy]g+\\s?m[aäe]h?r?\\b[\\s,.:!?-]*', 'i');
const FOLLOW_UP_MS = 8000; // "Figma." alone, then the command in the next sentence

const gray = (s) => `\x1b[90m${s}\x1b[0m`;
const cyan = (s) => `\x1b[36m${s}\x1b[0m`;
const green = (s) => `\x1b[32m${s}\x1b[0m`;
const red = (s) => `\x1b[31m${s}\x1b[0m`;
const ts = () => new Date().toTimeString().slice(0, 8);

const args = process.argv.slice(2);
const apiKey = process.env.ANTHROPIC_API_KEY || getKey('ANTHROPIC_API_KEY');
if (!apiKey) { console.log(red('No ANTHROPIC_API_KEY. Run: figma-cli plugins setup voice')); process.exit(1); }

// ─── Command queue: one design job at a time, in spoken order ───
const history = [];
const jobs = [];
let busy = false;

function enqueue(command) {
  jobs.push(command);
  pump();
}

async function pump() {
  if (busy || jobs.length === 0) return;
  busy = true;
  const command = jobs.shift();
  const t0 = Date.now();
  console.log(`${ts()} ${cyan('▶ ' + command)}`);
  try {
    const answer = await toolLoop(command, history, apiKey);
    console.log(`${ts()} ${green('✓')} ${answer || 'done'} ${gray(`(${((Date.now() - t0) / 1000).toFixed(1)} s)`)}`);
  } catch (err) {
    console.log(`${ts()} ${red('✗ ' + err.message)}`);
  }
  // keep context small: last 20 messages are enough for "make them blue"
  while (history.length > 20) history.shift();
  while (history.length && (history[0].role !== 'user' || typeof history[0].content !== 'string')) history.shift();
  busy = false;
  pump();
}

// ─── Wake word handling ───
let armedUntil = 0;

function onUtterance(text, meta = '') {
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
  console.log(`${ts()} ${gray(text + meta)}`);
}

// ─── Text mode (test without mic) ───
if (args.includes('--text')) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  console.log('Text mode. Type sentences as if spoken. Only lines with "Figma" run.\n');
  rl.on('line', (line) => onUtterance(line.trim()));
} else {
  // ─── Mic mode ───
  let mic = args[args.indexOf('--mic') + 1];
  if (!args.includes('--mic')) {
    const out = execSync('ffmpeg -f avfoundation -list_devices true -i "" 2>&1 || true', { encoding: 'utf-8', shell: true });
    const devices = [];
    let inAudio = false;
    for (const line of out.split('\n')) {
      if (line.includes('AVFoundation audio devices')) { inAudio = true; continue; }
      const m = inAudio && line.match(/\[(\d+)\] (.+)/);
      if (m) devices.push(`[${m[1]}] ${m[2].trim()}`);
    }
    console.log('\nMicrophones:\n  ' + devices.join('\n  ') + '\n');
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    mic = (await new Promise((r) => rl.question('Which mic? (Enter for 0): ', r))).trim() || '0';
    rl.close();
  }

  console.log(gray('Loading whisper model…'));
  const py = spawn(PY, [resolve(__dirname, 'listener.py'), mic], { stdio: ['ignore', 'pipe', 'inherit'] });
  createInterface({ input: py.stdout }).on('line', (line) => {
    let ev;
    try { ev = JSON.parse(line); } catch { return; }
    if (ev.type === 'ready') console.log(green(`\nListening. Start a sentence with "Figma" to design. Ctrl+C to stop.\n`));
    else if (ev.type === 'error') console.log(red(ev.message));
    else if (ev.type === 'utterance') onUtterance(ev.text, ` (${ev.transcribe_ms} ms)`);
  });
  py.on('close', (code) => { console.log(red(`listener stopped (${code})`)); process.exit(1); });
  process.on('SIGINT', () => { py.kill('SIGINT'); process.exit(0); });
}
