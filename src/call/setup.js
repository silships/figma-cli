// One-time setup for call mode's voice: a private Python with the Whisper
// speech model, all inside ~/.figma-ds-cli/voice. Nothing else on the Mac is
// touched, and `figma-cli call remove` deletes the whole folder.
//
// What is downloaded (about 860 MB): uv (a Python installer, 44 MB), Python
// 3.12 (55 MB), Apple's MLX and helper packages (300 MB) and the English
// Whisper small model (459 MB). No torch, numba or scipy: word timestamps are
// not used, so listener.py stubs that module.
import { existsSync, mkdirSync, rmSync, writeFileSync, readFileSync, statSync, readdirSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const VOICE_DIR = join(homedir(), '.figma-ds-cli', 'voice');
export const VOICE_PY = join(VOICE_DIR, 'venv', 'bin', 'python');
export const VOICE_MODEL = 'mlx-community/whisper-small-mlx';
export const VOICE_SIZE = 'about 860 MB';
const READY = join(VOICE_DIR, 'ready.json');
const UV_VERSION = '0.10.4';
const PACKAGES = ['mlx==0.32.5', 'numpy==2.5.5', 'tiktoken==0.14.0', 'huggingface_hub==2.5.0', 'tqdm', 'more-itertools', 'sounddevice==0.5.2'];
const VERSION = 1; // bump when the setup changes, so old installs redo it

// Env for every voice process: models and caches stay in the voice folder.
export const voiceEnv = () => ({
  ...process.env,
  HF_HOME: join(VOICE_DIR, 'models'),
  HF_HUB_DISABLE_TELEMETRY: '1',
  UV_CACHE_DIR: join(VOICE_DIR, 'cache'),
  UV_PYTHON_INSTALL_DIR: join(VOICE_DIR, 'python'),
});

export function voiceSupported() {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') {
    return 'Call mode works on Macs with an Apple chip (M1 or newer) for now.';
  }
  return null;
}

export function voiceReady() {
  try { return JSON.parse(readFileSync(READY, 'utf-8')).version === VERSION && existsSync(VOICE_PY); } catch { return false; }
}

function run(cmd, args, label) {
  return new Promise((res, rej) => {
    const p = spawn(cmd, args, { env: voiceEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    p.stdout.on('data', () => {});
    p.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    p.on('error', (e) => rej(new Error(`${label}: ${e.message}`)));
    p.on('close', (code) => (code === 0 ? res() : rej(new Error(`${label} failed. ${err.trim().split('\n').slice(-3).join(' ')}`))));
  });
}

function folderMB(dir) {
  let total = 0;
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) total += statSync(p).size;
    }
  };
  try { walk(dir); } catch {}
  return Math.round(total / 1e6);
}

// step(n, text) prints progress in plain words.
export async function setupVoice({ step = () => {} } = {}) {
  const unsupported = voiceSupported();
  if (unsupported) throw new Error(unsupported);
  mkdirSync(VOICE_DIR, { recursive: true });
  const uv = join(VOICE_DIR, 'bin', 'uv');

  step(1, 'Getting the installer');
  if (!existsSync(uv)) {
    mkdirSync(join(VOICE_DIR, 'bin'), { recursive: true });
    const url = `https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/uv-aarch64-apple-darwin.tar.gz`;
    await run('/bin/sh', ['-c', `curl -fsSL "${url}" | tar -xz -C "${join(VOICE_DIR, 'bin')}" --strip-components 1`], 'Download');
  }

  step(2, 'Installing Python (only for call mode)');
  if (!existsSync(VOICE_PY)) await run(uv, ['venv', '--quiet', '--python', '3.12', join(VOICE_DIR, 'venv')], 'Python');

  step(3, 'Installing the speech engine');
  await run(uv, ['pip', 'install', '--quiet', '--python', VOICE_PY, 'mlx-whisper==0.4.3', '--no-deps'], 'Speech engine');
  await run(uv, ['pip', 'install', '--quiet', '--python', VOICE_PY, ...PACKAGES], 'Speech engine');

  step(4, `Downloading the English speech model`);
  await run(VOICE_PY, ['-c', `from huggingface_hub import snapshot_download; snapshot_download(${JSON.stringify(VOICE_MODEL)})`], 'Speech model');

  rmSync(join(VOICE_DIR, 'cache'), { recursive: true, force: true });
  writeFileSync(READY, JSON.stringify({ version: VERSION, model: VOICE_MODEL, at: new Date().toISOString() }));
  return folderMB(VOICE_DIR);
}

export function removeVoice() {
  const mb = folderMB(VOICE_DIR);
  rmSync(VOICE_DIR, { recursive: true, force: true });
  return mb;
}
