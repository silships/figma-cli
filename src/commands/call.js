// Command: call — design in Figma by voice while you talk in a video call.
// Experimental. The voice (speech model) is a one-time download of about
// 860 MB into ~/.figma-ds-cli/voice, asked for before anything is downloaded.
//
//   figma-cli call            start (sets up the voice first if needed)
//   figma-cli call setup      only download the voice
//   figma-cli call remove     delete the voice download again
//
// Claude Code cannot hear the mic, so when it starts call mode (no terminal
// attached) the command opens a Terminal window and call mode runs there.
import chalk from 'chalk';
import { spawn, execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { program } from '../lib/cli-core.js';
import { getCdpPort } from '../figma-patch.js';
import { voiceSupported, voiceReady, setupVoice, removeVoice, VOICE_SIZE } from '../call/setup.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CALL_SCRIPT = resolve(__dirname, '../call/call.mjs');
const CLI_ENTRY = resolve(__dirname, '../index.js');

const say = (s = '') => console.log(s);
const fail = (s) => { console.log(chalk.red(s)); process.exit(1); };

async function ask(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const a = await new Promise((r) => rl.question(question, r));
  rl.close();
  return a.trim().toLowerCase();
}

async function install() {
  say(chalk.bold('Setting up the voice for call mode') + chalk.gray(` (${VOICE_SIZE}, takes a few minutes)`));
  try {
    const mb = await setupVoice({ step: (n, text) => say(chalk.gray(`  ${n}/4 ${text}…`)) });
    say(chalk.green(`✓ Voice is ready (${mb} MB)`));
  } catch (err) {
    fail(`✗ The voice setup stopped: ${err.message}\n  Check your internet connection and start call mode again. It continues where it stopped.`);
  }
}

// Ask before downloading. Without a terminal (Claude Code) only --yes downloads.
async function ensureVoice(yes) {
  if (voiceReady()) return;
  say(chalk.yellow('Call mode is experimental.'));
  say(`It needs a one-time download of ${chalk.bold(VOICE_SIZE)}: the speech model that turns your voice into text.`);
  say(chalk.gray('Your voice is turned into text on your Mac. Only sentences that sound like design requests go to Claude.'));
  if (!yes) {
    if (!process.stdin.isTTY) fail('Not downloaded yet. Ask the user first, then run: figma-cli call setup --yes');
    const a = await ask('Download it now? (Y/n) ');
    if (a && !a.startsWith('y') && !a.startsWith('j')) fail('Nothing was downloaded.');
  }
  await install();
}

async function figmaConnected() {
  try {
    const r = await fetch(`http://127.0.0.1:${getCdpPort()}/json`, { signal: AbortSignal.timeout(1500) });
    return (await r.json()).some((p) => /figma\.com\/(design|file)\//.test(p.url));
  } catch { return false; }
}

const quote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

// Claude Code has no mic: run call mode in its own Terminal window.
function openInTerminal(passArgs) {
  const cmd = [process.execPath, CLI_ENTRY, 'call', ...passArgs].map(quote).join(' ');
  const script = `tell application "Terminal"\n  activate\n  do script ${JSON.stringify(`clear; ${cmd}`)}\nend tell`;
  try { execFileSync('osascript', ['-e', script], { stdio: 'ignore' }); } catch (err) {
    fail(`Could not open a Terminal window (${err.message.split('\n')[0]}).`);
  }
  say(chalk.green('✓ Call mode opened in a new Terminal window.'));
  say('Talk normally in your call. Design requests show up in Figma, and that window lists what call mode heard and did.');
  say(chalk.gray('The first time, macOS asks whether Terminal may use the microphone: click Allow.'));
}

const call = program
  .command('call [action]')
  .description('Experimental: design in Figma by voice while you talk in a call (action: setup | remove)')
  .option('--file <name>', 'work only in this open Figma file (name or file key)')
  .option('--mic <name>', 'use another microphone than the Mac\'s default (name or number)')
  .option('--wake', 'only act on sentences that start with "Figma"')
  .option('--text', 'type sentences instead of speaking (test)')
  .option('--dry', 'show what would happen, change nothing')
  .option('-y, --yes', 'download the voice without asking')
  .option('--here', 'run in this terminal, never open a new window');

call.action(async (action, o) => {
  const unsupported = voiceSupported();
  if (unsupported && !o.text) fail(unsupported);

  if (action === 'setup') {
    if (voiceReady()) { say(chalk.green('✓ The voice for call mode is already set up.')); return process.exit(0); }
    await ensureVoice(o.yes);
    return process.exit(0);
  }
  if (action === 'remove') {
    const mb = removeVoice();
    say(chalk.green(`✓ Removed the call mode voice (${mb} MB freed).`));
    return process.exit(0);
  }
  if (action) fail(`Unknown action "${action}". Use: figma-cli call, figma-cli call setup or figma-cli call remove`);

  const passArgs = [];
  if (o.file) passArgs.push('--file', o.file);
  if (o.mic) passArgs.push('--mic', o.mic);
  if (o.wake) passArgs.push('--wake');
  if (o.dry) passArgs.push('--dry');
  if (o.text) passArgs.push('--text');

  if (!(await figmaConnected())) {
    fail('Figma is not connected yet. Connect Figma in Browser Mode first (in Claude Code say "connect to Figma"), open your design file, then start call mode again.');
  }
  // Started by Claude Code (no terminal): the new window asks about the
  // download itself, so the designer sees the question and the size.
  if (!o.text && !o.here && !process.stdin.isTTY) {
    openInTerminal(passArgs);
    return process.exit(0);
  }
  if (!o.text) await ensureVoice(o.yes);

  const args = [CALL_SCRIPT, ...(o.wake ? [] : ['--auto']), ...passArgs.filter((a) => a !== '--wake')];
  const child = spawn(process.execPath, args, { stdio: 'inherit', env: { ...process.env, FIGMA_CLI_ENTRY: CLI_ENTRY } });
  process.on('SIGINT', () => {});
  child.on('close', (code) => process.exit(code ?? 0));
});
