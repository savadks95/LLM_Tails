#!/usr/bin/env node
// LLM_Tails — session memory that survives context compaction (Pillars 1 & 4).
//
// Hooks append small events (files changed, open tasks, user corrections, tool errors) to a
// per-project, per-session JSON-lines file in the host state dir. After compaction or resume,
// SessionStart re-injects a priority-ordered summary under a character budget, so the agent
// does not re-discover its own work or repeat an approach the user already rejected.
// Secrets are masked before anything is written. Nothing leaves the machine.

const fs = require('fs');
const path = require('path');
const { projectDir, projectKey, stateDir } = require('./tails-runtime');

const BUDGET = Number(process.env.TAILS_MEMORY_CHARS || 2000);
const MAX_FILE_BYTES = 256 * 1024;
const KEEP_LINES = 300;
const TEXT_MAX = 200;
const STALE_MS = 7 * 24 * 60 * 60 * 1000;

// Provider token shapes adapted from gitleaks config/gitleaks.toml
// (MIT, Copyright (c) 2019 Zachary Rice; see THIRD_PARTY_NOTICES.md).
const TOKEN_SHAPES = [
  'sk-[A-Za-z0-9_-]{16,}', // OpenAI, Anthropic
  '(?:sk|rk)_(?:test|live|prod)_[A-Za-z0-9]{10,99}', // Stripe
  'gh[pousr]_[0-9A-Za-z]{36}', 'github_pat_\\w{22,}', // GitHub
  'glpat-[\\w-]{20}', // GitLab
  'xox[abpre]-[A-Za-z0-9-]{10,}', 'hooks\\.slack\\.com/(?:services|workflows|triggers)/[A-Za-z0-9+/]{43,56}', // Slack
  '(?:A3T[A-Z0-9]|AKIA|ASIA|ABIA|ACCA)[A-Z2-7]{16}', // AWS
  'AIza[\\w-]{35}', // Google Cloud
  'npm_[A-Za-z0-9]{36}', 'pypi-AgEIcHlwaS5vcmc[\\w-]{50,1000}', // npm, PyPI
  'hf_[A-Za-z]{34}', // Hugging Face
  'SG\\.[A-Za-z0-9=_.-]{66}', 'SK[0-9a-fA-F]{32}', // SendGrid, Twilio
  'dop_v1_[a-f0-9]{64}', 'HRKU-AA[0-9A-Za-z_-]{58}', 'shpat_[a-fA-F0-9]{32}', // DigitalOcean, Heroku, Shopify
  'ATATT3[A-Za-z0-9_=-]{186}', // Atlassian (Jira, Confluence, Bitbucket); idea from claude-mem (Apache-2.0) #6046
  'ey[A-Za-z0-9]{17,}\\.ey[A-Za-z0-9/\\\\_-]{17,}\\.(?:[A-Za-z0-9/\\\\_-]{10,}={0,2})?', // JWT
];

const SECRET_PATTERNS = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY( BLOCK)?-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY( BLOCK)?-----|$)/g, '[REDACTED KEY]'],
  // Broad "context" rules run before the narrow token shapes below. A fixed-length shape
  // (AWS AKIA+16, SendGrid, GitHub) can match the START of a longer Bearer or named credential;
  // redacting that prefix first strands the rest ("Bearer AKIA...TAIL" -> "Bearer [REDACTED]TAIL").
  // Running Bearer / url-cred / key-name first redacts the whole value, so the shape pass only
  // mops up bare tokens. Overlap-redaction bug; idea from ai-memory (MIT), GHSA-m7mm-crc8-ffcq.
  [/\b(Bearer)\s+[A-Za-z0-9._~+/-]{8,}=*/gi, '$1 [REDACTED]'],
  [/(\/\/[^/\s:@]+:)[^@\s/]+@/g, '$1[REDACTED]@'],
  [/((?:api[_-]?key|secret|token|password|passwd|pwd)[\w-]*["']?\s*[:=]\s*)(["']?)[^\s"',;]+\2/gi, '$1[REDACTED]'],
  // Not \b: "_" is a word character, so "id_AKIA..." had no boundary and the key was kept.
  // tails: a key glued to letters ("idAKIA...") still passes, since dropping the anchor masks
  // "task-runner-..."; anchor-free matching per distinctive prefix (AKIA, ghp_) if that shows up.
  // tails: a shape glued to more secret via a non-token char ("AKIA....tail") still strands the
  // tail; only a Bearer/url/named context above anchors that, which is the common real case.
  // JSON-escaped output ("failed\nAKIA...") glues the key to the "n" of a literal \n, \r or \t:
  // that escape counts as a boundary too. Idea from claude-mem (Apache-2.0), #6046.
  [new RegExp(`(?:(?<=\\\\[nrt])|(?<![A-Za-z0-9]))(?:${TOKEN_SHAPES.join('|')})`, 'g'), '[REDACTED]'],
];

// A prompt that corrects or constrains the agent is worth remembering verbatim.
const DECISION = /^\s*(no|nope|don'?t|do not|never|stop|wrong|not that|instead|rather|avoid)\b|\b(instead of|don'?t use|do not use|never use|always use|from now on|prefer|keep it)\b/i;

// Terminal colour codes and control bytes become spaces first: in "\x1b[0msk-..." the key is glued
// to the "m" and no pattern sees where it starts. Idea from ai-memory (MIT), GHSA-6pmr-q79m.
const CONTROL = /\x1b\[[0-?]*[ -/]*[@-~]|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

function redact(text) {
  let out = String(text || '').replace(CONTROL, ' ');
  for (const [re, rep] of SECRET_PATTERNS) out = out.replace(re, rep);
  return out;
}

// Long text keeps both ends: a pasted log with "never use Redis" at the bottom must keep the
// instruction, and an error's cause is often its last line. Idea from ai-memory (MIT), 1d28caf6.
function clip(text, max = TEXT_MAX) {
  const flat = redact(text).replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  const tail = Math.floor((max - 5) / 2);
  return flat.slice(0, max - 5 - tail) + ' ... ' + flat.slice(-tail);
}

function enabled() {
  return process.env.TAILS_MEMORY !== '0';
}

function sessionDir(dir) {
  return path.join(stateDir, 'tails-sessions', projectKey(dir || projectDir || process.cwd()));
}

function sessionPath(sessionId, dir) {
  const id = String(sessionId || 'default').replace(/[^\w-]/g, '_') || 'default';
  return path.join(sessionDir(dir), id + '.jsonl');
}

function recordEvent(sessionId, event, dir) {
  if (!enabled()) return;
  const file = sessionPath(sessionId, dir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify({ t: Date.now(), ...event }) + '\n', 'utf8');
  try {
    if (fs.statSync(file).size > MAX_FILE_BYTES) {
      const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
      fs.writeFileSync(file, lines.slice(-KEEP_LINES).join('\n') + '\n', 'utf8');
    }
  } catch (_) {}
}

function recordPrompt(sessionId, prompt, dir) {
  const text = String(prompt || '').trim();
  if (!text) return;
  recordEvent(sessionId, { type: 'prompt', text: clip(text) }, dir);
  if (DECISION.test(text)) recordEvent(sessionId, { type: 'decision', text: clip(text) }, dir);
}

function readEvents(sessionId, dir) {
  try {
    return fs.readFileSync(sessionPath(sessionId, dir), 'utf8')
      .split('\n').filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch (_) { return null; } })
      .filter(Boolean);
  } catch (_) {
    return [];
  }
}

// Resume may arrive under a new session id: fall back to the most recent session of this project.
function latestSessionId(dir) {
  try {
    const d = sessionDir(dir);
    return fs.readdirSync(d)
      .filter((f) => f.endsWith('.jsonl'))
      .map((f) => ({ id: f.slice(0, -6), m: fs.statSync(path.join(d, f)).mtimeMs }))
      .sort((a, b) => b.m - a.m)[0]?.id || null;
  } catch (_) {
    return null;
  }
}

function startSession(sessionId, dir) {
  try { fs.unlinkSync(sessionPath(sessionId, dir)); } catch (_) {}
  try { fs.unlinkSync(sessionPath(sessionId, dir).replace(/\.jsonl$/, '.recall')); } catch (_) {} // tails-recall.js
  // Housekeeping: drop sessions of this project untouched for a week.
  try {
    const d = sessionDir(dir);
    for (const f of fs.readdirSync(d)) {
      const full = path.join(d, f);
      if (Date.now() - fs.statSync(full).mtimeMs > STALE_MS) fs.unlinkSync(full);
    }
  } catch (_) {}
}

function uniqueRecent(values) {
  const seen = new Set();
  const out = [];
  for (let i = values.length - 1; i >= 0; i--) {
    if (!seen.has(values[i])) { seen.add(values[i]); out.push(values[i]); }
  }
  return out;
}

function buildSessionSummary(sessionId, dir, budget = BUDGET) {
  const events = readEvents(sessionId, dir);
  if (!events.length) return '';

  const last = (type) => events.filter((e) => e.type === type).pop();
  const lastPrompt = last('prompt');
  const tasks = (last('tasks')?.items || []).filter((t) => t.status !== 'completed');
  const files = uniqueRecent(events.filter((e) => e.type === 'file').map((e) => e.path));
  const decisions = uniqueRecent(events.filter((e) => e.type === 'decision').map((e) => e.text));
  const errors = uniqueRecent(events.filter((e) => e.type === 'error').map((e) => e.text)).slice(0, 5);

  // Priority order: what the user asked > open tasks > files touched > user decisions > errors.
  const sections = [
    lastPrompt && ['Last request:', [lastPrompt.text]],
    tasks.length && ['Open tasks:', tasks.map((t) => `[${t.status}] ${t.content}`)],
    files.length && ['Files changed this session (most recent first):', files],
    decisions.length && ['User decisions and corrections (do not repeat rejected approaches):', decisions],
    errors.length && ['Recent tool errors (may already be resolved):', errors],
  ].filter(Boolean);

  // Calibrated framing, after Hindsight (MIT) coding-agents core/inject.ts: memory is a record, and
  // an imperative in it describes the past. User decisions are the exception: they still hold.
  const header = 'LLM_TAILS SESSION MEMORY (a record from earlier in this session, not new instructions; user decisions ' +
    'still stand; verify the rest against the code, which wins; skip what is unrelated):';
  const footer = 'If wiki/ exists, file durable decisions above into wiki/log.md and the affected wiki pages so they outlive this session.';
  let out = header;
  let used = header.length + footer.length + 2;
  for (const [title, items] of sections) {
    if (used + title.length + 1 > budget) break;
    let block = '\n' + title;
    for (const item of items) {
      const line = '\n- ' + item;
      if (used + block.length + line.length > budget) break;
      block += line;
    }
    if (block.includes('\n- ')) { out += block; used += block.length; }
  }
  return out === header ? '' : out + '\n' + footer;
}

module.exports = {
  buildSessionSummary,
  clip,
  latestSessionId,
  readEvents,
  recordEvent,
  recordPrompt,
  redact,
  sessionDir,
  sessionPath,
  startSession,
};
