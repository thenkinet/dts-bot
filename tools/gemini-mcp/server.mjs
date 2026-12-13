#!/usr/bin/env node
// tools/gemini-mcp/server.mjs: PR #207. A small MCP server that asks Google Gemini for a second opinion.
// Tooling only: nothing in src/, desk/ or probe/ imports it, and it never touches the engine or an order.
//
// Two tools:
//   gemini_review  the brief, the changes (git diff) and the files touched -> issues ranked by severity
//   gemini_relay   a question passed word for word -> Gemini's answer
//
// No API key lives here, and the server reads none: the network secret of the Claude environment adds
// the key to every request to generativelanguage.googleapis.com on the way out.
// No dependencies: MCP over stdio is newline-delimited JSON-RPC, written out below.

import { readFileSync, realpathSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The one setting line: which Gemini model and how much thinking each mode uses.
export const MODELS = { review: { model: 'gemini-4-neon', thinking: 'medium' }, relay: { model: 'gemini-4-hydrogen', thinking: 'low' } };

export const API = 'https://generativelanguage.googleapis.com/v1beta/models';
export const MAX_FILE_BYTES = 200_000;   // one file larger than this is refused (sent as a note instead)
export const MAX_TOTAL_BYTES = 900_000;  // files + diff together, so one request stays a sensible size
const TIMEOUT_MS = { review: 240_000, relay: 120_000 };

export const REPO_ROOT = realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..'));

// ---------- Which files Gemini may see ----------

const REFUSED_NAMES = [
  /^\.dev\.vars/i,                       // .dev.vars, .dev.vars.example, ...
  /^\.env/i,                             // .env, .env.local, .env.local.example, ...
  /\.(pem|key|p8|p12|pfx|jks|keystore|crt|cer|der|asc|gpg|kdbx)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)/i,
  /secret/i, /credential/i, /private[-_.]?key/i, /^\.npmrc$/i, /^\.netrc$/i,
];
const REFUSED_DIRS = new Set(['.git', 'node_modules', '.wrangler']);

// Returns { ok: true, abs, rel } or { ok: false, reason }. Checks the real path (links followed),
// so a link inside the repo that points outside it is refused too.
export function checkPath(p, root = REPO_ROOT) {
  if (typeof p !== 'string' || !p.trim()) return { ok: false, reason: 'empty path' };
  let abs;
  try { abs = realpathSync(path.resolve(root, p)); } catch { return { ok: false, reason: 'not found' }; }
  const rel = path.relative(root, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return { ok: false, reason: 'outside the repository' };
  const parts = rel.split(path.sep);
  if (parts.some((d) => REFUSED_DIRS.has(d.toLowerCase()))) return { ok: false, reason: 'private folder' };
  if (parts.some((name) => REFUSED_NAMES.some((re) => re.test(name)))) return { ok: false, reason: 'may hold a key or secret' };
  // The name as asked for is checked too, in case a harmless-looking link points at a secret file's name.
  if (REFUSED_NAMES.some((re) => re.test(path.basename(p)))) return { ok: false, reason: 'may hold a key or secret' };
  let st;
  try { st = statSync(abs); } catch { return { ok: false, reason: 'not found' }; }
  if (!st.isFile()) return { ok: false, reason: 'not a file' };
  if (st.size > MAX_FILE_BYTES) return { ok: false, reason: `too large (${st.size} bytes)` };
  return { ok: true, abs, rel };
}

// Reads the allowed files; refused ones come back as a short note, never their content.
export function readFiles(paths = [], root = REPO_ROOT, budget = MAX_TOTAL_BYTES) {
  const files = []; const refused = []; let used = 0;
  const list = Array.isArray(paths) ? paths : (typeof paths === 'string' && paths ? [paths] : []);
  for (const p of [...new Set(list)]) {
    const c = checkPath(p, root);
    if (!c.ok) { refused.push({ path: String(p), reason: c.reason }); continue; }
    let text;
    try { text = readFileSync(c.abs, 'utf8'); } catch { refused.push({ path: c.rel, reason: 'unreadable' }); continue; }
    if (text.includes('\u0000')) { refused.push({ path: c.rel, reason: 'binary file' }); continue; }
    if (used + text.length > budget) { refused.push({ path: c.rel, reason: 'size budget reached' }); continue; }
    used += text.length; files.push({ path: c.rel, text });
  }
  return { files, refused, used };
}

const refusedName = (n) => n.split('/').some((part) => REFUSED_DIRS.has(part.toLowerCase()) || REFUSED_NAMES.some((re) => re.test(part)));
const unquote = (n) => (n.startsWith('"') && n.endsWith('"') ? n.slice(1, -1).replace(/\\(.)/g, '$1') : n);
const stripPrefix = (n) => n.replace(/^[ab]\//, '');

// File names a diff chunk mentions: its "diff --git" header (quoted names too) and its ---/+++ lines.
function diffNames(ch) {
  const names = [];
  const h = ch.match(/^diff --git (.+)$/m);
  if (h) {
    const m = h[1].match(/^("(?:[^"\\]|\\.)*"|\S+) ("(?:[^"\\]|\\.)*"|\S+)$/);
    if (m) names.push(stripPrefix(unquote(m[1])), stripPrefix(unquote(m[2])));
    else names.push(null); // a header we cannot read
  }
  for (const m of ch.matchAll(/^(?:---|\+\+\+) (.+?)(?:\t.*)?$/gm)) {
    const n = unquote(m[1].trim());
    if (n !== '/dev/null') names.push(stripPrefix(n));
  }
  for (const m of ch.matchAll(/^(?:rename|copy) (?:from|to) (.+)$/gm)) names.push(unquote(m[1].trim()));
  return names;
}

// Drops the parts of a diff that belong to refused files (a key file must not leak through the diff).
// Fails closed: a chunk whose header cannot be read is dropped too.
export function filterDiff(diff, root = REPO_ROOT) {
  if (!diff) return { diff: '', dropped: [] };
  // One chunk per file: split at each "diff --git" line and at each ---/+++ pair (plain diffs have no header).
  const chunks = diff.split(/(?=^diff --git )|(?=^--- .*\n\+\+\+ )/m);
  const kept = []; const dropped = [];
  for (const ch of chunks) {
    const names = diffNames(ch);
    if (names.includes(null)) { dropped.push('(unreadable diff header)'); continue; }
    const bad = names.find((n) => refusedName(n));
    if (bad !== undefined) dropped.push(bad); else kept.push(ch);
  }
  return { diff: kept.join(''), dropped: [...new Set(dropped)] };
}

function git(args, root) {
  try { return execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 20_000_000, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return ''; }
}

// The changes not yet committed (staged and unstaged), with the files they touch.
export function localChanges(root = REPO_ROOT) {
  const diff = git(['diff', 'HEAD', '--no-color'], root);
  const touched = git(['diff', 'HEAD', '--name-only', '--diff-filter=d'], root).split('\n').filter(Boolean);
  const untracked = git(['ls-files', '--others', '--exclude-standard'], root).split('\n').filter(Boolean);
  return { diff, touched: [...touched, ...untracked], untracked };
}

// ---------- Prompts ----------

export const REVIEW_INSTRUCTIONS = [
  'You are a senior engineer giving an independent second opinion on a code change.',
  'Review ONLY the change and the code it touches. Look for: bugs, wrong logic, edge cases, race conditions,',
  'security problems (keys, secrets, unsafe input), anything that could place, change or cancel an order by mistake,',
  'anything that adds latency on the trading path, missing or weak tests, and breaks of the project rules in the brief.',
  'Answer as a numbered list ranked by severity, most severe first. For each issue give:',
  '  severity (CRITICAL / HIGH / MEDIUM / LOW), file and line if known, the problem in one or two plain sentences,',
  '  and the fix you suggest.',
  'Do not list style preferences unless they hide a real risk. If you find nothing worth fixing, say so plainly.',
  'End with one line: your overall verdict (safe to commit / fix first).',
].join('\n');

export function buildReviewPrompt({ brief, diff, files, refused, dropped, focus }) {
  const out = [];
  out.push('# Project brief\n' + (brief?.trim() || '(none given)'));
  if (focus?.trim()) out.push('# What the author wants checked most\n' + focus.trim());
  out.push('# The changes (git diff)\n' + (diff?.trim() ? '```diff\n' + diff.trim() + '\n```' : '(no diff given)'));
  for (const f of files) out.push(`# File: ${f.path}\n\`\`\`\n${f.text}\n\`\`\``);
  const left = [...refused.map((r) => `${r.path} (${r.reason})`), ...dropped.map((d) => `${d} (diff hidden: may hold a key or secret)`)];
  if (left.length) out.push('# Left out on purpose\n' + left.join('\n'));
  return out.join('\n\n');
}

export function buildRelayPrompt({ question, files, refused }) {
  if (!files.length && !refused.length) return question;
  const out = [question];
  for (const f of files) out.push(`# File: ${f.path}\n\`\`\`\n${f.text}\n\`\`\``);
  if (refused.length) out.push('# Left out on purpose\n' + refused.map((r) => `${r.path} (${r.reason})`).join('\n'));
  return out.join('\n\n');
}

// ---------- Gemini call ----------

export async function askGemini(mode, prompt, { system, fetchImpl = fetch } = {}) {
  const { model, thinking } = MODELS[mode];
  const body = {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: { thinkingConfig: { thinkingLevel: thinking } },
  };
  if (system) body.systemInstruction = { parts: [{ text: system }] };
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS[mode]);
  let res;
  try {
    res = await fetchImpl(`${API}/${model}:generateContent`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: ctl.signal,
    });
  } catch (e) {
    throw new Error(ctl.signal.aborted ? `Gemini (${model}) did not answer within ${TIMEOUT_MS[mode] / 1000} s` : `could not reach Gemini: ${e.cause?.message || e.message}`);
  } finally { clearTimeout(timer); }
  const raw = await res.text();
  let j; try { j = JSON.parse(raw); } catch { j = null; }
  if (!res.ok) {
    const msg = j?.error?.message || raw.slice(0, 300);
    throw new Error(`Gemini (${model}) answered HTTP ${res.status}: ${msg}` + (res.status === 400 || res.status === 403 ? ' (is the Gemini network secret set for this environment?)' : ''));
  }
  const cand = j?.candidates?.[0];
  const text = (cand?.content?.parts || []).filter((p) => !p.thought && typeof p.text === 'string').map((p) => p.text).join('');
  if (!text.trim()) throw new Error(`Gemini (${model}) sent no text (finish reason: ${cand?.finishReason || j?.promptFeedback?.blockReason || 'unknown'})`);
  return { text, model, thinking, usage: j.usageMetadata || null };
}

// ---------- Tools ----------

export const TOOLS = [
  {
    name: 'gemini_review',
    description: `Ask Gemini (${MODELS.review.model}, ${MODELS.review.thinking} thinking) for an independent code review: issues ranked by severity. `
      + 'Leave diff and paths empty to review the uncommitted changes of this repository (git diff HEAD plus new files). '
      + 'The server reads the files itself; it refuses .dev.vars, .env files, key files and anything outside the repository.',
    inputSchema: {
      type: 'object',
      properties: {
        brief: { type: 'string', description: 'Short project brief: what the project is, its architecture and its safety rules. Empty = the "Project brief" section of CLAUDE.md.' },
        diff: { type: 'string', description: 'The changes as a git diff. Empty = git diff HEAD of this repository.' },
        paths: { type: 'array', items: { type: 'string' }, description: 'Repository paths of the files touched. Empty = the files in the diff plus new untracked files.' },
        focus: { type: 'string', description: 'Optional: what to check most.' },
      },
    },
  },
  {
    name: 'gemini_relay',
    description: `Pass a question to Gemini (${MODELS.relay.model}, ${MODELS.relay.thinking} thinking) word for word and return its answer. `
      + 'Optional repository files can be attached by path (same refusals as gemini_review).',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: "The user's question, exactly as they wrote it." },
        paths: { type: 'array', items: { type: 'string' }, description: 'Optional repository paths to attach.' },
      },
      required: ['question'],
    },
  },
];

export function briefFromClaudeMd(root = REPO_ROOT) {
  try {
    const md = readFileSync(path.join(root, 'CLAUDE.md'), 'utf8');
    const m = md.match(/^## Project brief\s*\n([\s\S]*?)(?=^## |(?![\s\S]))/m);
    return m ? m[1].trim() : '';
  } catch { return ''; }
}

function footer(r, extra = []) {
  const u = r.usage ? ` · ${r.usage.promptTokenCount ?? '?'} in / ${r.usage.candidatesTokenCount ?? '?'} out tokens` : '';
  return [`— ${r.model}, ${r.thinking} thinking${u}`, ...extra].join('\n');
}

export async function callTool(name, args = {}, { root = REPO_ROOT, fetchImpl } = {}) {
  if (name === 'gemini_review') {
    const givenDiff = typeof args.diff === 'string' && args.diff.trim() ? args.diff : '';
    const givenPaths = Array.isArray(args.paths) && args.paths.length ? args.paths : null;
    const local = (!givenDiff || !givenPaths) ? localChanges(root) : null;
    const paths = givenPaths || local.touched;
    let { diff, dropped } = filterDiff(givenDiff || local.diff, root);
    if (diff.length > MAX_TOTAL_BYTES / 2) { diff = diff.slice(0, MAX_TOTAL_BYTES / 2) + '\n[diff cut here: too long]\n'; dropped.push('(end of the diff: too long)'); }
    const { files, refused } = readFiles(paths, root, MAX_TOTAL_BYTES - diff.length);
    if (!diff.trim() && !files.length) {
      const left = [...refused.map((x) => `${x.path} (${x.reason})`), ...dropped];
      return { text: 'Nothing to review: no changes or readable files to send.' + (left.length ? ` Left out: ${left.join('; ')}` : ''), isError: true };
    }
    const brief = args.brief?.trim() || briefFromClaudeMd(root);
    const prompt = buildReviewPrompt({ brief, diff, files, refused, dropped, focus: args.focus });
    const r = await askGemini('review', prompt, { system: REVIEW_INSTRUCTIONS, fetchImpl });
    const notes = [`Sent: ${files.length} file(s)${diff ? ' + diff' : ''}.`];
    if (refused.length || dropped.length) notes.push('Not sent: ' + [...refused.map((x) => `${x.path} (${x.reason})`), ...dropped.map((d) => `${d} (diff hidden)`)].join('; '));
    return { text: `${r.text}\n\n${footer(r, notes)}` };
  }
  if (name === 'gemini_relay') {
    if (typeof args.question !== 'string' || !args.question.trim()) return { text: 'No question given.', isError: true };
    const { files, refused } = readFiles(args.paths || [], root);
    const r = await askGemini('relay', buildRelayPrompt({ question: args.question, files, refused }), { fetchImpl });
    const notes = refused.length ? ['Not sent: ' + refused.map((x) => `${x.path} (${x.reason})`).join('; ')] : [];
    return { text: `${r.text}\n\n${footer(r, notes)}` };
  }
  return { text: `Unknown tool: ${name}`, isError: true };
}

// ---------- MCP over stdio (newline-delimited JSON-RPC 2.0) ----------

export async function handle(msg, opts = {}) {
  const { id, method, params } = msg || {};
  const reply = (result) => ({ jsonrpc: '2.0', id, result });
  const fail = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
  if (id === undefined || id === null) return null; // a notification: no answer
  switch (method) {
    case 'initialize':
      return reply({
        protocolVersion: params?.protocolVersion || '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'gemini', version: '1.0.0' },
        instructions: 'Second opinion from Google Gemini. gemini_review = ranked code review; gemini_relay = pass a question word for word.',
      });
    case 'ping': return reply({});
    case 'tools/list': return reply({ tools: TOOLS });
    case 'tools/call': {
      try {
        const r = await callTool(params?.name, params?.arguments || {}, opts);
        return reply({ content: [{ type: 'text', text: r.text }], isError: !!r.isError });
      } catch (e) {
        return reply({ content: [{ type: 'text', text: `Gemini call failed: ${e.message}` }], isError: true });
      }
    }
    default: return fail(-32601, `Method not found: ${method}`);
  }
}

function serve() {
  let buf = '';
  const pending = new Set();
  const send = (o) => process.stdout.write(JSON.stringify(o) + '\n');
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); continue; }
      const job = handle(msg).then((out) => { if (out) send(out); }).finally(() => pending.delete(job));
      pending.add(job);
    }
  });
  // When Claude Code closes the pipe, finish the answers still in flight, then stop.
  process.stdin.on('end', () => Promise.allSettled([...pending]).then(() => process.exit(0)));
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) serve();
