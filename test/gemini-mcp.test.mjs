// gemini-mcp.test.mjs: PR #207, the Gemini second-opinion MCP server (tooling only, no network in this test).
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, symlinkSync, realpathSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { MODELS, checkPath, readFiles, filterDiff, callTool, handle, briefFromClaudeMd, REPO_ROOT } from '../tools/gemini-mcp/server.mjs';

let fails = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack}`); } };

// A small fake repository with a secret next to normal files, and a folder outside it.
const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'gem-')));
const root = path.join(base, 'repo');
mkdirSync(path.join(root, 'src'), { recursive: true });
mkdirSync(path.join(root, '.git'));
writeFileSync(path.join(root, 'src', 'a.js'), 'export const a = 1;\n');
writeFileSync(path.join(root, '.dev.vars'), 'PARADEX_PRIVATE_KEY=0xdead\n');
writeFileSync(path.join(root, '.env'), 'X=1\n');
writeFileSync(path.join(root, '.env.local.example'), 'X=\n');
writeFileSync(path.join(root, 'bot.pem'), '-----BEGIN PRIVATE KEY-----\n');
writeFileSync(path.join(root, '.git', 'config'), '[core]\n');
writeFileSync(path.join(base, 'outside.txt'), 'not yours\n');
symlinkSync(path.join(base, 'outside.txt'), path.join(root, 'src', 'link.txt'));
symlinkSync(path.join(root, '.dev.vars'), path.join(root, 'src', 'innocent.js'));
writeFileSync(path.join(root, 'CLAUDE.md'), '# x\n\n## Project brief\n\nTrade safely.\n\n## Other\n\nno\n');

// A fake Gemini that records what it was sent.
const sent = [];
const fakeFetch = async (url, init) => {
  sent.push({ url, body: JSON.parse(init.body), headers: init.headers });
  return new Response(JSON.stringify({
    candidates: [{ content: { parts: [{ text: 'thinking…', thought: true }, { text: '1. HIGH src/a.js:1 something' }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
  }), { status: 200 });
};

await t('One setting line: review = gemini-4-neon medium, relay = gemini-4-hydrogen low', () => {
  assert.deepEqual(MODELS, { review: { model: 'gemini-4-neon', thinking: 'medium' }, relay: { model: 'gemini-4-hydrogen', thinking: 'low' } });
  const src = readFileSync(path.join(REPO_ROOT, 'tools', 'gemini-mcp', 'server.mjs'), 'utf8');
  assert.equal((src.match(/gemini-4-neon/g) || []).length, 1, 'model name written once');
  assert.equal((src.match(/gemini-4-hydrogen/g) || []).length, 1, 'model name written once');
});

await t('No key anywhere: the server never reads or sends one', () => {
  const src = readFileSync(path.join(REPO_ROOT, 'tools', 'gemini-mcp', 'server.mjs'), 'utf8');
  assert.ok(!/process\.env/.test(src), 'no environment variables read');
  assert.ok(!/x-goog-api-key|[?&]key=/i.test(src), 'no key header or query');
});

await t('Normal repo file is allowed', () => {
  const c = checkPath('src/a.js', root);
  assert.equal(c.ok, true); assert.equal(c.rel, path.join('src', 'a.js'));
});

await t('Secrets and private places are refused', () => {
  for (const p of ['.dev.vars', '.env', '.env.local.example', 'bot.pem', '.git/config', 'src/innocent.js']) {
    const c = checkPath(p, root);
    assert.equal(c.ok, false, p); assert.match(c.reason, /secret|private/, p);
  }
});

await t('Outside the repository is refused (.., absolute path, link pointing out)', () => {
  assert.equal(checkPath('../outside.txt', root).reason, 'outside the repository');
  assert.equal(checkPath(path.join(base, 'outside.txt'), root).reason, 'outside the repository');
  assert.equal(checkPath('/etc/passwd', root).reason, 'outside the repository');
  assert.equal(checkPath('src/link.txt', root).reason, 'outside the repository');
  assert.equal(checkPath('nope.js', root).reason, 'not found');
});

await t('readFiles returns notes, never content, for refused files', () => {
  const r = readFiles(['src/a.js', '.dev.vars', '../outside.txt'], root);
  assert.deepEqual(r.files.map((f) => f.path), [path.join('src', 'a.js')]);
  assert.equal(r.refused.length, 2);
  assert.ok(!JSON.stringify(r).includes('0xdead'));
});

await t('Diff chunks of secret files are dropped', () => {
  const diff = 'diff --git a/src/a.js b/src/a.js\n+ok\ndiff --git a/.dev.vars b/.dev.vars\n+PARADEX_PRIVATE_KEY=0xdead\n';
  const r = filterDiff(diff, root);
  assert.ok(r.diff.includes('+ok')); assert.ok(!r.diff.includes('0xdead')); assert.deepEqual(r.dropped, ['.dev.vars']);
});

await t('Diff filter fails closed: quoted names, no-prefix diffs, plain ---/+++ diffs, renames, bad headers', () => {
  const cases = [
    'diff --git "a/.env\\t" "b/.env\\t"\n+X=1\n',
    'diff --git .dev.vars .dev.vars\n--- .dev.vars\n+++ .dev.vars\n+K=0xdead\n',
    '--- a/.dev.vars\n+++ b/.dev.vars\n+K=0xdead\n',
    'diff --git a/src/x.js b/src/x.js\nrename from src/x.js\nrename to bot.pem\n',
    'diff --git a/.GIT/config b/.GIT/config\n+x\n',
    'diff --git weird header here\n+K=0xdead\n',
  ];
  for (const d of cases) {
    const r = filterDiff('diff --git a/src/a.js b/src/a.js\n+ok\n' + d, root);
    assert.ok(r.diff.includes('+ok'), d); assert.ok(!r.diff.includes(d.split('\n')[0]) && !r.diff.includes('0xdead'), d);
    assert.equal(r.dropped.length, 1, d);
  }
});

await t('Mixed-case private folders are refused', () => {
  writeFileSync(path.join(root, '.git', 'HEAD'), 'ref\n');
  // On a case-insensitive disk .GIT/HEAD would open .git/HEAD; refuse by name either way.
  const c = checkPath('.git/HEAD', root); assert.equal(c.ok, false);
  assert.equal(readFiles(['.GIT/HEAD'], root).files.length, 0);
});

await t('Odd inputs do not crash: blank diff with paths, paths as a string', async () => {
  sent.length = 0;
  const r = await callTool('gemini_review', { diff: '   ', paths: ['src/a.js'] }, { root, fetchImpl: fakeFetch });
  assert.equal(r.isError, undefined); assert.equal(sent.length, 1);
  assert.deepEqual(readFiles('src/a.js', root).files.map((f) => f.path), [path.join('src', 'a.js')]);
  assert.equal(readFiles(42, root).files.length, 0);
});

await t('Brief comes from the CLAUDE.md "Project brief" section when none is given', () => {
  assert.equal(briefFromClaudeMd(root), 'Trade safely.');
});

await t('Review: neon + medium thinking, brief/diff/files sent, secret never sent', async () => {
  sent.length = 0;
  const r = await callTool('gemini_review', { diff: 'diff --git a/src/a.js b/src/a.js\n+x\n', paths: ['src/a.js', '.dev.vars'] }, { root, fetchImpl: fakeFetch });
  assert.equal(sent.length, 1);
  assert.match(sent[0].url, /models\/gemini-4-neon:generateContent$/);
  assert.equal(sent[0].body.generationConfig.thinkingConfig.thinkingLevel, 'medium');
  const prompt = sent[0].body.contents[0].parts[0].text;
  assert.match(prompt, /Trade safely\./); assert.match(prompt, /export const a = 1/); assert.match(prompt, /\.dev\.vars \(may hold a key/);
  assert.ok(!JSON.stringify(sent[0]).includes('0xdead'));
  assert.match(sent[0].body.systemInstruction.parts[0].text, /ranked by severity/);
  assert.ok(!r.text.includes('thinking…'), 'thought parts are not shown');
  assert.match(r.text, /1\. HIGH/); assert.match(r.text, /gemini-4-neon, medium thinking/); assert.match(r.text, /Not sent: \.dev\.vars/);
  assert.deepEqual(Object.keys(sent[0].headers), ['content-type'], 'no key header');
});

await t('Relay: hydrogen + low thinking, question passed word for word', async () => {
  sent.length = 0;
  const q = '  Is   VAMP better than microprice?\nKeep it short.  ';
  const r = await callTool('gemini_relay', { question: q }, { root, fetchImpl: fakeFetch });
  assert.match(sent[0].url, /models\/gemini-4-hydrogen:generateContent$/);
  assert.equal(sent[0].body.generationConfig.thinkingConfig.thinkingLevel, 'low');
  assert.equal(sent[0].body.contents[0].parts[0].text, q, 'exactly the same text');
  assert.equal(sent[0].body.systemInstruction, undefined, 'nothing added');
  assert.match(r.text, /gemini-4-hydrogen, low thinking/);
});

await t('Gemini error comes back as a clear tool error', async () => {
  const bad = async () => new Response(JSON.stringify({ error: { message: 'API key not valid' } }), { status: 400 });
  const out = await handle({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'gemini_relay', arguments: { question: 'hi' } } }, { root, fetchImpl: bad });
  assert.equal(out.result.isError, true);
  assert.match(out.result.content[0].text, /HTTP 400: API key not valid .*network secret/);
});

await t('MCP: initialize, tools/list, unknown method, notifications ignored', async () => {
  const init = await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  assert.equal(init.result.protocolVersion, '2025-06-18'); assert.deepEqual(init.result.capabilities, { tools: {} });
  const list = await handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.deepEqual(list.result.tools.map((x) => x.name), ['gemini_review', 'gemini_relay']);
  assert.equal((await handle({ jsonrpc: '2.0', id: 3, method: 'nope' })).error.code, -32601);
  assert.equal(await handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
});

await t('Runs as a real stdio server (as Claude Code starts it from .mcp.json)', async () => {
  const cfg = JSON.parse(readFileSync(path.join(REPO_ROOT, '.mcp.json'), 'utf8')).mcpServers.gemini;
  assert.equal(cfg.command, 'node'); assert.ok(!JSON.stringify(cfg).match(/key/i), 'no key in .mcp.json');
  const p = spawn(cfg.command, cfg.args, { cwd: REPO_ROOT, stdio: ['pipe', 'pipe', 'ignore'] });
  let out = '';
  p.stdout.on('data', (d) => { out += d; });
  p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
  p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
  p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'gemini_review', arguments: { diff: 'diff --git a/.env b/.env\n+X=1\n', paths: ['.dev.vars'] } } }) + '\n');
  p.stdin.end(); // answers still in flight must be finished before the server stops
  await new Promise((r) => p.on('close', r));
  const lines = out.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 3);
  assert.equal(lines[2].result.isError, true); assert.match(lines[2].result.content[0].text, /Nothing to review/);
  assert.equal(lines[0].result.serverInfo.name, 'gemini');
  assert.equal(lines[1].result.tools.length, 2);
});

await t('Tooling only: nothing in the bot imports it', () => {
  const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.ok(!pkg.dependencies?.['@modelcontextprotocol/sdk'], 'no new dependency');
});

if (fails) { console.log(`\n${fails} test(s) failed`); process.exit(1); }
console.log('\nAll gemini-mcp tests passed');
