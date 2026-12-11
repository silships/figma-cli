// Restarting Figma waits for the old process, and diagnose says why the debug
// port is closed (#45). verify has a temp folder on Windows (#28).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { closedPortReason } from '../src/lib/connect-plan.js';
import { waitForExit } from '../src/platform.js';
import { verifyPath } from '../src/commands/export-eval.js';

test('waits until the process is really gone', async () => {
  let left = 3;
  assert.equal(await waitForExit(() => left-- > 0, { timeoutMs: 1000, stepMs: 1 }), true);
  assert.equal(left, -1);
});

test('gives up when the process stays', async () => {
  assert.equal(await waitForExit(() => true, { timeoutMs: 20, stepMs: 5 }), false);
});

test('tells "not patched" from "patched but started without the port"', () => {
  assert.match(closedPortReason({ patched: false, figmaRunning: true }).reason, /not patched/i);
  const opened = closedPortReason({ patched: true, figmaRunning: true });
  assert.match(opened.reason, /without the debug port/i);
  assert.match(opened.fix, /quit figma/i);
  assert.match(closedPortReason({ patched: true, figmaRunning: false }).reason, /not running/i);
  assert.ok(closedPortReason({ patched: null, figmaRunning: true }).fix);
});

test('verify saves into the temp folder of the system', () => {
  assert.equal(verifyPath('1:2', 'darwin'), '/tmp/figma-verify-1-2.png');
  assert.equal(verifyPath('1:2', 'linux'), '/tmp/figma-verify-1-2.png');
  assert.doesNotMatch(verifyPath('1:2', 'win32', 'C:\\Users\\x\\Temp'), /^\/tmp/);
  assert.match(verifyPath('1:2', 'win32', 'C:\\Users\\x\\Temp'), /Temp.figma-verify-1-2\.png$/);
});
