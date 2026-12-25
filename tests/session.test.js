#!/usr/bin/env node

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

// Isolated state: never touch the real ~/.claude while testing
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tails-session-test-'));
const project = path.join(tmp, 'project');
fs.mkdirSync(project);
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude');
process.env.CLAUDE_PROJECT_DIR = project;
delete process.env.LLM_TAILS_DEFAULT_MODE;

const HOOKS = path.join(__dirname, '..', 'hooks');
const session = require('../hooks/tails-session');
const { guard } = require('../hooks/tails-read-guard');
const { CONTEXT_LIMIT } = require('../hooks/tails-activate');

// Run a hook the way the plugin does: `node -e "require(<hook>)"` with JSON on stdin (a string is sent as is)
function runHook(file, input, env = {}) {
  const res = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(path.join(HOOKS, file))})`], {
    input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8', cwd: project,
    env: { ...process.env, ...env },
  });
  assert.strictEqual(res.status, 0, res.stderr);
  return res.stdout;
}

try {
  // 1. Secrets are masked before anything is stored
  assert.ok(!session.redact('key sk-abcdefghijklmnopqrstuv').includes('abcdefghij'));
  assert.ok(!session.redact('password: hunter2').includes('hunter2'));
  assert.ok(!session.redact('Authorization: Bearer abc.def.ghi123').includes('abc.def'));
  assert.ok(!session.redact('https://bob:s3cret@example.com').includes('s3cret'));
  assert.strictEqual(session.redact('rename tokenize() helper'), 'rename tokenize() helper');
  const pgp = '-----BEGIN PGP PRIVATE KEY BLOCK-----\nlQOYBGXsecret\n-----END PGP PRIVATE KEY BLOCK-----';
  assert.strictEqual(session.redact(`key: ${pgp} done`), 'key: [REDACTED KEY] done');
  for (const token of ['sk_live_' + 'a'.repeat(24), 'glpat-' + 'x'.repeat(20), 'npm_' + 'a'.repeat(36),
    'hf_' + 'a'.repeat(34), 'ASIA' + 'A'.repeat(16), 'gho_' + 'a'.repeat(36), 'dop_v1_' + 'a'.repeat(64),
    'eyJhbGciOiJIUzI1NiJ9xx.eyJzdWIiOiIxMjM0NTY3ODkwIn0.' + 's'.repeat(20)]) {
    assert.ok(!session.redact(`deploy with ${token} now`).includes(token), `gitleaks shape masked: ${token.slice(0, 8)}`);
  }
  // A colour code or "_" right before a key used to hide it from the word boundary
  const sk = 'sk-ant-api03-' + 'A'.repeat(40);
  const aws = 'AKIA' + 'B'.repeat(16);
  for (const glued of ['\x1b[31m' + sk, '\x1b[0mBearer abcdefgh12345', 'id_' + aws, 'token\x00' + aws]) {
    assert.ok(!/AAAAAAAAAA|BBBBBBBBBB|abcdefgh12345/.test(session.clip(glued)), `glued key masked: ${JSON.stringify(glued.slice(0, 8))}`);
  }
  assert.strictEqual(session.redact('use task-runner-config-loader here'), 'use task-runner-config-loader here', 'sk- inside a word stays');
  // JSON-escaped output glues a key to the "n" of a literal \n; Atlassian tokens have their own shape
  assert.ok(!session.redact('{"err":"failed\\n' + aws + '"}').includes(aws), 'key after a literal \\n masked');
  assert.ok(!session.redact('jira ATATT3' + 'x'.repeat(186)).includes('xxxxxxxxxx'), 'Atlassian token masked');
  assert.strictEqual(session.redact('see\\nothing new'), 'see\\nothing new', 'a literal \\n alone is untouched');
  // A Bearer value that starts with a token shape must be redacted whole, not left with a tail:
  // the shape pass used to consume the prefix and strand the rest. ai-memory GHSA-m7mm-crc8-ffcq.
  assert.ok(!session.redact('Authorization: Bearer AKIA' + 'B'.repeat(16) + 'SECRETTAILZZZZ').includes('SECRETTAILZZZZ'),
    'Bearer value starting with a token shape is redacted whole (overlap)');
  // Named credentials whose value the old rules cut short or never saw
  for (const text of [
    'postgres://bob:pa@S3CRETV4L@db.host/x', 'redis://:S3CRETV4L@cache:6379', 'Cookie: a=1; sid=S3CRETV4L',
    'curl -b "sid=S3CRETV4L" https://x', 'curl -s -u bob:S3CRETV4L https://x', 'Authorization: Basic S3CRETV4L==',
    'password: "two words S3CRETV4L"', "secret => 'two words S3CRETV4L'", '{\\"token\\": \\"a b S3CRETV4L\\"}',
    'password="cut off S3CRETV4L', 'PRIVATE_KEY=S3CRETV4L', 'AccountKey=S3CRETV4L==', 'mysql --password S3CRETV4L',
    'aws configure set aws_secret_access_key ' + 'x'.repeat(31) + 'S3CRETV4L',
  ]) assert.ok(!session.redact(text).includes('S3CRETV4L'), `masked: ${text}`);
  // Provider shapes added 2026-12-25. Joined at run time so no secret scanner flags this file.
  const X = (n) => 'aB3dE5gH7j'.repeat(20).slice(0, n);
  const H = (n) => 'a1b2c3d4'.repeat(20).slice(0, n);
  for (const token of [
    ['xapp', `1-A0B1-123-${H(64)}`], ['PMAK', `${H(24)}-${H(34)}`], ['xkeysib', `${H(64)}-${X(16)}`], ['sq0atp', X(22)],
    ['NRAK', X(27)], ['GOCSPX', X(28)], ['tskey', `auth-${X(12)}-${X(32)}`], ['xai', X(80)],
  ].map((p) => p.join('-')).concat([
    ['pscale', `tkn_${X(43)}`], ['rubygems', H(48)], ['lin', `api_${X(40)}`], ['figd', X(40)], ['dckr', `pat_${X(27)}`],
    ['nfp', X(36)], ['vcp', X(56)], ['r8', X(37)], ['gsk', X(52)], ['whsec', X(32)], ['sbp', H(40)], ['sb', `secret_${X(30)}`],
  ].map((p) => p.join('_')), [`hvs.${X(95)}`, `pat${X(14)}.${H(64)}`, `ya29.${X(60)}`, `EAAA${X(60)}`, `ABSK${X(120)}`,
    `123456789:A${X(34)}`, `bot123456789:A${X(34)}`])) {
    assert.ok(!session.redact(`use ${token} now`).includes(token.slice(-12)), `shape masked: ${token.slice(0, 8)}`);
  }
  assert.ok(!session.redact('\\u001b[0m' + aws).includes(aws), 'key after a JSON-escaped colour code masked');
  // Ordinary text stays as typed: over-masking would lose the user's own instructions
  for (const text of [
    'use --token not env', 'cookie: use the new one', 'curl -b jar.txt https://x', 'open http://localhost:3000/users/@me',
    'see https://example.com/a@b', 'never store a password in the repo', 'ran at 12:30:45', 'path C:\\repo\\src',
  ]) assert.strictEqual(session.redact(text), text);
  const started = Date.now();
  for (const s of ['-', 'curl ', '--a', 'cookie:', '"', '//a:b@']) session.redact(s.repeat(20000));
  assert.ok(Date.now() - started < 5000, 'long repetitive output is masked in reasonable time');
  // Long text keeps both ends: the instruction after a pasted log survives
  const clipped = session.clip('pasted log line '.repeat(30) + 'never use Redis');
  assert.ok(clipped.length === 200 && clipped.startsWith('pasted log') && clipped.endsWith('never use Redis'), clipped);

  // 2. Hooks record prompts, corrections, files, tasks and errors
  const id = 'sess-1';
  runHook('tails-mode-tracker.js', { session_id: id, prompt: 'Add rate limiting to the login route' });
  runHook('tails-mode-tracker.js', { session_id: id, prompt: "No, don't use Redis, keep it in memory" });
  runHook('tails-mode-tracker.js', { session_id: id, prompt: '/tails ultra' });
  runHook('tails-post-tool.js', { session_id: id, hook_event_name: 'PostToolUse', tool_name: 'Edit',
    tool_input: { file_path: path.join(project, 'src', 'login.js') } });
  runHook('tails-post-tool.js', { session_id: id, hook_event_name: 'PostToolUse', tool_name: 'TodoWrite',
    tool_input: { todos: [{ content: 'Write limiter', status: 'completed' }, { content: 'Add test', status: 'in_progress' }] } });
  runHook('tails-post-tool.js', { session_id: id, hook_event_name: 'PostToolUseFailure', tool_name: 'Bash',
    error: 'Exit code 1\ntoken=abc123secret npm test failed' });
  // AskUserQuestion answers are user decisions (shape of Claude Code's toolUseResult)
  const question = 'Which store should the limiter use? '.repeat(6);
  runHook('tails-post-tool.js', { session_id: id, hook_event_name: 'PostToolUse', tool_name: 'AskUserQuestion',
    tool_input: { questions: [{ question, header: 'Store', options: [], multiSelect: false }] },
    tool_response: { questions: [{ question, header: 'Store', options: [], multiSelect: false }], answers: { [question]: 'SQLite' } } });
  assert.ok(require('../hooks/claude-hooks.json').hooks.PostToolUse.some((g) => /AskUserQuestion/.test(g.matcher)), 'Claude Code wires AskUserQuestion');

  const summary = session.buildSessionSummary(id);
  assert.ok(summary.includes("don't use Redis"), 'Should keep the user correction');
  assert.ok(summary.includes('src/login.js'), 'Should list changed files relative to the project');
  assert.ok(summary.includes('[in_progress] Add test') && !summary.includes('Write limiter'), 'Only open tasks');
  assert.ok(summary.includes('npm test failed') && !summary.includes('abc123secret'), 'Errors kept, secrets masked');
  assert.ok(!summary.includes('/tails ultra'), 'Mode commands are not memory');
  assert.ok(summary.includes('Answered "Store": SQLite'), 'AskUserQuestion answer kept as a decision, under its short header');
  const small = session.buildSessionSummary(id, undefined, 400);
  assert.ok(small.length <= 400, 'Budget respected');
  assert.ok(small.includes('Last request:'), 'Header and footer leave room for memory in a small budget');
  assert.ok(small.includes('user decisions still stand'), 'User corrections are framed as still in force');

  // 3. After compaction, SessionStart restores memory and stays under the host's context limit
  const restored = JSON.parse(runHook('tails-activate.js', { session_id: id, source: 'compact' }));
  const ctx = restored.hookSpecificOutput.additionalContext;
  assert.ok(ctx.includes('LLM_TAILS SESSION MEMORY') && ctx.includes("don't use Redis"));
  assert.ok(ctx.length <= CONTEXT_LIMIT, `SessionStart context ${ctx.length} exceeds ${CONTEXT_LIMIT}`);

  // 3b. /tails-end reads the same memory from the agent's shell (no hook env, project = cwd)
  const env = { ...process.env };
  delete env.CLAUDE_PROJECT_DIR;
  const printed = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'memory.js')],
    { cwd: project, env, encoding: 'utf8' }).stdout;
  assert.ok(printed.includes("don't use Redis") && printed.includes('src/login.js'), 'memory.js prints session memory');
  if (process.platform === 'win32') {
    const { projectKey } = require('../hooks/tails-runtime');
    assert.strictEqual(projectKey('D:\\Work\\App'), projectKey('d:\\work\\app'), 'Windows keys ignore case');
  }

  // 4. A fresh session starts with clean memory
  const fresh = JSON.parse(runHook('tails-activate.js', { session_id: id, source: 'startup' }));
  assert.ok(!fresh.hookSpecificOutput.additionalContext.includes('SESSION MEMORY'));
  assert.deepStrictEqual(session.readEvents(id), []);

  // 5. Read guard: advise in full, deny in ultra, ranged reads untouched
  const big = path.join(tmp, 'big.log');
  fs.writeFileSync(big, 'x'.repeat(200 * 1024));
  assert.deepStrictEqual(guard({ tool_input: { file_path: big } }, 'full').deny, false);
  assert.strictEqual(guard({ tool_input: { file_path: big } }, 'ultra').deny, true);
  assert.strictEqual(guard({ tool_input: { file_path: big, limit: 100 } }, 'ultra'), null);
  assert.strictEqual(guard({ tool_input: { file_path: big } }, 'off'), null);
  const denied = JSON.parse(runHook('tails-read-guard.js', { tool_name: 'Read', tool_input: { file_path: big } },
    { LLM_TAILS_DEFAULT_MODE: 'ultra' }));
  assert.strictEqual(denied.hookSpecificOutput.permissionDecision, 'deny');

  // 6. "off" holds for the rest of the session (subagents, memory), and a new session resets it
  runHook('tails-mode-tracker.js', { session_id: id, prompt: 'stop tails' });
  assert.strictEqual(runHook('tails-subagent.js', {}), '', 'No rules for subagents while off');
  runHook('tails-mode-tracker.js', { session_id: id, prompt: 'add a cache' });
  assert.ok(!session.readEvents(id).some((e) => e.text === 'add a cache'), 'No memory while off');
  assert.strictEqual(runHook('tails-activate.js', { session_id: id, source: 'compact' }), '', 'Off survives compaction');
  const next = JSON.parse(runHook('tails-activate.js', { session_id: 'sess-2', source: 'startup' }));
  assert.ok(next.hookSpecificOutput.additionalContext.includes('LLM_TAILS MODE ACTIVE'), 'New session starts active');

  // 7. Subagents and session start get the compact ruleset, so the handoff, memory and map keep
  // their budgets; TAILS_RULES=full restores the full skill
  const sub = JSON.parse(runHook('tails-subagent.js', {})).hookSpecificOutput.additionalContext;
  assert.ok(sub.includes('LLM_TAILS MODE ACTIVE') && sub.includes('Never hallucinate'));
  const { getSessionInstructions } = require('../hooks/tails-instructions');
  const compact = getSessionInstructions('full');
  const start = fresh.hookSpecificOutput.additionalContext; // level differs here: set earlier by /tails ultra
  assert.ok(start.includes('Full rules and examples: the `tails` skill') && !start.includes('## Persistence'),
    'Session start injects the compact rules');
  assert.ok(compact.length < CONTEXT_LIMIT / 2, 'Compact rules leave half the budget for project context');
  process.env.TAILS_RULES = 'full';
  assert.ok(compact.length < getSessionInstructions('full').length * 0.7, 'TAILS_RULES=full restores the full skill');
  delete process.env.TAILS_RULES;

  // 8. Hook input piped through PowerShell on Windows starts with a BOM, raw or as "ï»¿"
  const bomId = 'sess-bom';
  runHook('tails-mode-tracker.js', '﻿' + JSON.stringify({ session_id: bomId, prompt: 'Use pnpm, not npm' }));
  runHook('tails-post-tool.js', 'ï»¿' + JSON.stringify({ session_id: bomId,
    hook_event_name: 'PostToolUse', tool_name: 'Write', tool_input: { file_path: path.join(project, 'pnpm-workspace.yaml') } }));
  const bomEvents = session.readEvents(bomId);
  assert.ok(bomEvents.some((e) => e.type === 'prompt' && e.text === 'Use pnpm, not npm'), 'BOM prompt recorded');
  assert.ok(bomEvents.some((e) => e.type === 'file' && e.path === 'pnpm-workspace.yaml'), 'BOM tool event recorded');
  runHook('tails-mode-tracker.js', 'ï»¿' + JSON.stringify({ session_id: bomId, prompt: '/tails lite' }));
  assert.strictEqual(require('../hooks/tails-runtime').readMode(), 'lite', 'BOM /tails switch applied');

  // 9. Codex: PostToolUse sends apply_patch (paths in the patch, relative to the session cwd) and update_plan
  const codexHooks = require('../hooks/claude-codex-hooks.json').hooks.PostToolUse;
  assert.ok(codexHooks.some((g) => /apply_patch/.test(g.matcher) && /update_plan/.test(g.matcher)), 'Codex wires PostToolUse');
  const cx = 'sess-codex';
  runHook('tails-post-tool.js', { session_id: cx, hook_event_name: 'PostToolUse', tool_name: 'apply_patch', cwd: project,
    tool_input: { command: '*** Begin Patch\n*** Update File: src/a.js\n@@\n-x\n+y\n*** Add File: src/b.js\n+z\n' +
      '*** Delete File: old.js\n*** Update File: src/c.js\n*** Move to: src/d.js\n@@\n-q\n+r\n*** End Patch' } });
  runHook('tails-post-tool.js', { session_id: cx, hook_event_name: 'PostToolUse', tool_name: 'apply_patch',
    cwd: path.join(project, 'pkg'), tool_input: { command: '*** Begin Patch\n*** Update File: x.js\n*** End Patch' } });
  runHook('tails-post-tool.js', { session_id: cx, hook_event_name: 'PostToolUse', tool_name: 'update_plan',
    tool_input: { plan: [{ step: 'Parse patch', status: 'completed' }, { step: 'Write test', status: 'in_progress' }] } });
  const cxFiles = session.readEvents(cx).filter((e) => e.type === 'file').map((e) => e.path);
  assert.deepStrictEqual(cxFiles, ['src/a.js', 'src/b.js', 'old.js', 'src/c.js', 'src/d.js', 'pkg/x.js']);
  const cxSummary = session.buildSessionSummary(cx);
  assert.ok(cxSummary.includes('[in_progress] Write test') && !cxSummary.includes('Parse patch'), 'Codex plan = open tasks');

  // 10. Wiki recall: once per session, on the first prompt that names a topic
  fs.mkdirSync(path.join(project, 'wiki', 'entities'), { recursive: true });
  fs.writeFileSync(path.join(project, 'wiki', 'index.md'), '# Index\n- [[entities/auth]] rate limiting, login\n');
  fs.writeFileSync(path.join(project, 'wiki', 'entities', 'auth.md'),
    '# Auth\nSessions.\n## Rate limiting\nLogin attempts are limited in memory per IP (see src/limiter.js:L10).\n');
  fs.writeFileSync(path.join(project, 'wiki', 'entities', 'billing.md'), '# Billing\nInvoices go out monthly via Stripe.\n');
  const rc = 'sess-recall';
  assert.strictEqual(runHook('tails-mode-tracker.js', { session_id: rc, prompt: 'hi, please help' }), '', 'No topic, no recall');
  assert.strictEqual(runHook('tails-mode-tracker.js', { session_id: rc, prompt: '/tails-wiki-query login rate limiting' }), '',
    'Slash commands are not searched');
  const recalled = JSON.parse(runHook('tails-mode-tracker.js', { session_id: rc,
    prompt: 'Why is login rate limiting kept in memory?' })).hookSpecificOutput.additionalContext;
  assert.ok(recalled.includes('LLM_TAILS WIKI RECALL') && recalled.includes('wiki/entities/auth.md > Rate limiting'));
  assert.ok(!recalled.includes('billing') && !recalled.includes('wiki/index.md'), 'Only matching sections, never the index');
  assert.ok(recalled.length <= 1200, 'Recall budget respected');
  assert.strictEqual(runHook('tails-mode-tracker.js', { session_id: rc, prompt: 'And login rate limiting for the API?' }), '',
    'Recall runs once per session');
  assert.strictEqual(runHook('tails-mode-tracker.js', { session_id: 'sess-recall-off', prompt: 'login rate limiting' },
    { TAILS_RECALL: '0' }), '', 'TAILS_RECALL=0 disables it');
  assert.strictEqual(runHook('tails-mode-tracker.js', { session_id: 'sess-recall-stray',
    prompt: 'make the monthly dark mode toggle animate' }), '', 'One incidental shared word ("monthly") is not a match');
  assert.ok(runHook('tails-mode-tracker.js', { session_id: 'sess-recall-head', prompt: 'explain billing quickly' })
    .includes('wiki/entities/billing.md'), 'One word naming the section heading still recalls it');

  // 11. Host text in the prompt channel: machine turns record nothing, wrapper blocks are dropped
  const mt = 'sess-machine';
  for (const prompt of [
    '<task-notification><status>completed</status><summary>Agent finished</summary></task-notification>',
    'Another Claude session sent a message: never use the cache',
    'This session is being continued from a previous conversation. The user chose X instead of Y.',
  ]) runHook('tails-mode-tracker.js', { session_id: mt, prompt });
  runHook('tails-mode-tracker.js', { session_id: mt,
    prompt: '<system-reminder>Do not use npm instead of pnpm.</system-reminder>\nAdd a health check route' });
  const mtEvents = session.readEvents(mt);
  assert.deepStrictEqual(mtEvents.map((e) => [e.type, e.text]), [['prompt', 'Add a health check route']],
    'Only the user\'s words are recorded; no decision taken from host text');
  assert.strictEqual(require('../hooks/tails-runtime').userPromptText('<pasted_content id="1">x</pasted_content> fix'),
    '<pasted_content id="1">x</pasted_content> fix', 'Unknown tags are the user\'s text');

  console.log('✓ tests/session.test.js passed');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
