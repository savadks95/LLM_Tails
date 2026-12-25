#!/usr/bin/env node

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

// Isolated state: never touch the real ~/.claude while testing
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tails-runtime-test-'));
process.env.CLAUDE_CONFIG_DIR = tmp;
delete process.env.CLAUDE_PROJECT_DIR;
delete process.env.CURSOR_PROJECT_DIR;
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));

const {
  normalizeMode,
  normalizeConfigMode,
  isDeactivationCommand,
  isShellSafe,
  defaultMode,
} = require('../hooks/tails-config');
const { setMode, readMode, clearMode, isCodexMemoryAgent, stripBom } = require('../hooks/tails-runtime');

// 1. Config normalization
assert.strictEqual(normalizeMode('lite'), 'lite');
assert.strictEqual(normalizeMode('FULL'), 'full');
assert.strictEqual(normalizeMode('ultra'), 'ultra');
assert.strictEqual(normalizeMode('off'), 'off');
assert.strictEqual(normalizeMode('invalid'), null);

assert.strictEqual(normalizeConfigMode('review'), 'review');
assert.strictEqual(normalizeConfigMode('full'), 'full');

// 2. Deactivation command detection
assert.strictEqual(isDeactivationCommand('stop tails'), true);
assert.strictEqual(isDeactivationCommand('stop tails!'), true);
assert.strictEqual(isDeactivationCommand('normal mode'), true);
assert.strictEqual(isDeactivationCommand('stop ponytail'), true);
assert.strictEqual(isDeactivationCommand('add a normal mode toggle to settings'), false);

// 3. Shell safety
assert.strictEqual(isShellSafe('/home/user/project'), true);
assert.strictEqual(isShellSafe('C:\\Users\\user\\project'), true);
assert.strictEqual(isShellSafe('/path/with;rm -rf /'), false);
assert.strictEqual(isShellSafe('/path/with`whoami`'), false);

// 4. Mode runtime persistence
setMode('ultra');
assert.strictEqual(readMode(), 'ultra');
assert.ok(fs.existsSync(path.join(tmp, '.tails-active')), 'State written to the isolated dir');
clearMode();
assert.strictEqual(readMode(), null);
fs.writeFileSync(path.join(tmp, '.tails-active'), 'garbage\n');
assert.strictEqual(readMode(), null, 'Invalid state is ignored');

// 5. Hook input through PowerShell on Windows: a BOM, raw or decoded as Windows-1252
assert.strictEqual(stripBom('﻿{"a":1}'), '{"a":1}');
assert.strictEqual(stripBom('ï»¿{"a":1}'), '{"a":1}');
assert.strictEqual(stripBom('{"prompt":"﻿ kept"}'), '{"prompt":"﻿ kept"}', 'Only a leading BOM is removed');

// 6. Codex's own background memory agent is not a user session
assert.strictEqual(isCodexMemoryAgent({ cwd: 'C:\\Users\\me\\.codex\\memories' }), true);
assert.strictEqual(isCodexMemoryAgent({ cwd: '/home/me/.Codex/memories/' }), true);
assert.strictEqual(isCodexMemoryAgent({ cwd: '/repo', prompt: '## Memory Writing Agent\nmerge notes' }), true);
assert.strictEqual(isCodexMemoryAgent({ cwd: '/repo/memories', prompt: 'fix the memories page' }), false);

// 7. Hook launchers start the hook in every shell a host may use. Windows PowerShell 5.1 can strip the
// double quotes around `node -e "..."` (Ponytail #1452), so the code inside must run without them too.
const ROOT = path.join(__dirname, '..');
const manifests = ['claude-hooks.json', 'claude-codex-hooks.json', 'copilot-hooks.json'].map((f) => require('../hooks/' + f).hooks);
const launchers = manifests.flatMap((h) => Object.values(h).flat().flatMap((g) => g.hooks || [g])).map((h) => h.powershell || h.command);
for (const command of launchers) {
  const m = command.match(/\/hooks\/\.source,\/([\w.-]+)\/\.source/);
  assert.ok(m && fs.existsSync(path.join(ROOT, 'hooks', m[1])), `launcher names a real hook: ${command}`);
}
const env = { ...process.env, CLAUDE_PLUGIN_ROOT: ROOT, PLUGIN_ROOT: ROOT };
for (const k of ['PLUGIN_DATA', 'COPILOT_PLUGIN_DATA', 'QODER_SESSION_ID', 'CODEBUDDY_PLUGIN_ROOT', 'CURSOR_VERSION',
  'LLM_TAILS_DEFAULT_MODE', 'TAILS_DEFAULT_MODE']) delete env[k];
const opts = { env, cwd: tmp, encoding: 'utf8', input: '{"source":"startup"}' };
const starts = (name, r) => assert.ok(/LLM_TAILS MODE ACTIVE/.test(r.stdout), `${name}: ${r.stderr}`);
const command = manifests[1].SessionStart[0].hooks[0].command;
starts('system shell', spawnSync(command, { ...opts, shell: true }));
if (process.platform === 'win32') {
  const ps = (text, extra) => spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', text], { ...opts, ...extra });
  starts('PowerShell', ps(command));
  starts('PowerShell, quotes stripped', ps(command, { windowsVerbatimArguments: true }));
  starts('PowerShell, Copilot entry', ps(manifests[2].sessionStart[0].powershell));
}

console.log('✓ tests/runtime.test.js passed');
