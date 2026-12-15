// Timeout policy shared by the CLI and the daemon.
//
// Code sent to Figma keeps running after the caller stops waiting: CDP cannot
// cancel it. So a timeout is not a connection failure, and re-running the same
// code (a retry, or a fallback to the direct connection) can create a second
// copy of whatever the first run is still building.

export const EVAL_TIMEOUT_MS = 30000;
export const RENDER_TIMEOUT_MS = 90000;
export const MAX_EVAL_TIMEOUT_MS = 180000;

// Daemon side: the budget an eval request asked for, clamped to sane bounds.
export function evalTimeoutMs(requested) {
  const n = Number(requested);
  if (!Number.isFinite(n) || n <= 0) return EVAL_TIMEOUT_MS;
  return Math.min(Math.max(n, 1000), MAX_EVAL_TIMEOUT_MS);
}

// CLI side: `--timeout <seconds>` of eval/run → { timeoutMs } for the daemon
// (clamped like the daemon clamps it) and the wait of the HTTP call, a little
// longer, so the daemon's own timeout fires first and names the real budget.
// No option → null: the daemon's default applies.
export function evalTimeoutOption(seconds) {
  if (seconds === undefined || seconds === null) return null;
  const n = Number(seconds);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`--timeout takes seconds, got "${seconds}"`);
  const timeoutMs = evalTimeoutMs(n * 1000);
  return { timeoutMs, waitMs: timeoutMs + 5000 };
}

// 'timeout'    — Figma did not answer in time; the code may still finish.
// 'interrupted' — the connection broke after the code was sent; it may have run.
// 'connection' — the daemon or Figma could not be reached; nothing ran.
// 'code'       — the code ran and threw.
export function classifyDaemonError(err) {
  const msg = String((err && err.message) || err || '');
  if (/before it answered/.test(msg) || ['ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET'].includes(err?.cause?.code)) return 'interrupted';
  if ((err && (err.name === 'TimeoutError' || err.name === 'AbortError')) || /\btime(d)?\s*out\b|timeout/i.test(msg)) return 'timeout';
  if (/ECONNREFUSED|ECONNRESET|fetch failed|socket hang up|disconnected|Not connected|Plugin not connected/i.test(msg)) return 'connection';
  return 'code';
}

// Only code that never reached Figma may be sent again: a second run creates
// everything the first one created once more.
export function mayRetryEval(err) {
  return classifyDaemonError(err) === 'connection';
}

export function interruptedMessage(who) {
  return `${who} before it answered. The command may have run: check the canvas before running it again (a second run can create a duplicate).`;
}

export function timeoutMessage(seconds) {
  return `Figma did not answer within ${seconds}s. The command may still be running in Figma and finish on its own: check the canvas before running it again (a second run can create a duplicate).`;
}
