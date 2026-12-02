import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'self-check-test-'));
process.env.CLAUDEGRAM_ENV_PATH = path.join(dataDir, 'no-such.env');
process.env.TELEGRAM_BOT_TOKEN = 'test-token';
process.env.DATA_DIR = dataDir;
process.env.CLAUDE_MODEL = 'claude-opus-5-5';
process.env.CLAUDE_CODE_OAUTH_TOKEN ??= 'test-oauth';
delete process.env.SECRETARY_SELF_CHECK;

const { config } = await import('../src/config.js');
const sc = await import('../src/secretary/self-check.js');
const { askSecretary, sdkRuntime, selfCheckRuntime } = await import('../src/secretary/agent.js');
const { RunTrace } = await import('../src/secretary/run-trace.js');

after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

const setMode = (mode: 'off' | 'log' | 'fix') => ((config as { SECRETARY_SELF_CHECK: string }).SECRETARY_SELF_CHECK = mode);
beforeEach(() => setMode('log'));

const ctx = { houseRules: 'Answer format: top = quote block with 🎯 Ask.', question: 'apa kabar?', asker: 'Alice', kind: 'answer' as const, toolsUsed: [] };
const reply = (value: unknown) => async () => JSON.stringify(value);
const check = (draft: string, model: (...a: never[]) => Promise<string>, mode: 'log' | 'fix' = 'fix', timeoutMs = 5000) =>
  sc.selfCheck(draft, ctx, { mode, timeoutMs, model: model as never });

test('the default mode is log: nothing posted is ever changed until someone switches it to fix', () => {
  assert.equal(config.SECRETARY_SELF_CHECK, 'log');
  assert.equal(config.SECRETARY_SELF_CHECK_TIMEOUT_MS, 5000);
});

test('a pass keeps the draft; a fix that keeps every fact replaces it in fix mode only', async () => {
  assert.deepEqual((await check('Baik!', reply({ ok: true }))).verdict, 'pass');
  const draft = 'Fine, see https://t.me/c/1/2 and ping @WilliamN40 at 16:37 for 4 pax.';
  const fixed = '> 🎯 Ask: kabar\nBaik, lihat https://t.me/c/1/2 dan ping @WilliamN40 jam 16:37 untuk 4 pax.';
  const fix = await check(draft, reply({ ok: false, issues: ['language', 'format'], fixed }));
  assert.equal(fix.verdict, 'fixed');
  assert.equal(fix.text, fixed);
  assert.deepEqual(fix.issues, ['language', 'format']);
  const logged = await check(draft, reply({ ok: false, issues: ['language'], fixed }), 'log');
  assert.equal(logged.verdict, 'fixed');
  assert.equal(logged.text, draft, 'log mode never changes the answer');
});

test('MUST PASS: a fix that drops a link, @mention or number is refused and the draft is posted', async () => {
  const draft = 'Booked for 4 pax at 12:30, details https://example.com/x, @Dmark003 confirm.';
  for (const fixed of [
    'Booked for 4 pax at 12:30, @Dmark003 confirm.', // link gone
    'Booked for 4 pax at 12:30, details https://example.com/x, confirm.', // mention gone
    'Booked for some people, details https://example.com/x, @Dmark003 confirm.', // numbers gone
    'ok', // far shorter
  ]) {
    const result = await check(draft, reply({ ok: false, issues: ['format'], fixed }));
    assert.equal(result.verdict, 'flagged', fixed);
    assert.equal(result.text, draft, fixed);
  }
});

test('MUST PASS: a dropped number is refused even when its digits survive inside another number', () => {
  // From the 2 Dec eval: "5" dropped while "15" stays, "12" dropped while "2026-11-30" stays.
  assert.equal(sc.fixKeepsFacts('Leave at 5, arrive 15 min later.', 'Leave now, arrive 15 min later.'), false);
  assert.equal(sc.fixKeepsFacts('Booked 12 seats on 2026-11-30.', 'Booked seats on 2026-11-30.'), false);
  assert.equal(sc.fixKeepsFacts('Leave at 5, arrive 15 min later.', '> Leave at 5, arrive 15 min later.'), true);
});

test('MUST PASS: fail-open on an error, a timeout or an unreadable reply, within the time budget', async () => {
  const draft = 'Here is the answer.';
  const failing = await check(draft, async () => {
    throw new Error('boom');
  });
  assert.deepEqual([failing.verdict, failing.text], ['error', draft]);
  const started = Date.now();
  const slow = await check(draft, () => new Promise<string>(() => {}), 'fix', 150);
  assert.deepEqual([slow.verdict, slow.text], ['timeout', draft]);
  assert.ok(Date.now() - started < 1000, 'the timeout bounds the wait');
  for (const raw of ['not json', '{"issues": []}', '']) {
    const bad = await check(draft, async () => raw);
    assert.deepEqual([bad.verdict, bad.text], ['error', draft], raw);
  }
  assert.equal((await check('', reply({ ok: false }))).verdict, 'skipped');
});

test('note numbers are removed even without the model; tables and headings are flagged by code', async () => {
  assert.deepEqual(sc.codeIssues('As note #12 says…'), ['note_number']);
  assert.deepEqual(sc.codeIssues('| a | b |\n|---|---|'), ['markdown']);
  assert.deepEqual(sc.codeIssues('# Title\ntext'), ['markdown']);
  assert.deepEqual(sc.codeIssues('#General is quiet, issue #4 fixed'), []);
  const offline = await check('I saved it, see note #12.', async () => {
    throw new Error('down');
  });
  assert.deepEqual([offline.verdict, offline.text], ['fixed', 'I saved it, see note.']);
  const missed = await check('I saved it in note #12 for 3 days.', reply({ ok: true }));
  assert.equal(missed.text, 'I saved it in note for 3 days.');
});

test('outside contact is only flagged, never rewritten; long drafts are checked but not rewritten', async () => {
  const draft = 'Done, I emailed the landlord.';
  const flagged = await check(draft, reply({ ok: false, issues: ['outside_contact'] }));
  assert.deepEqual([flagged.verdict, flagged.text, flagged.issues], ['flagged', draft, ['outside_contact']]);
  const long = 'x '.repeat(sc.MAX_FIX_CHARS);
  let prompt = '';
  const result = await check(long, async (_s: string, p: string) => {
    prompt = p;
    return JSON.stringify({ ok: false, issues: ['format'], fixed: long + '!' });
  });
  assert.equal(result.text, long);
  assert.match(prompt, /too long to rewrite/);
});

// ── Inside a run, with a stand-in for Claude ──────────────────────────

let chatSeq = -1009300;
async function run(answer: string, checker: (...a: never[]) => Promise<string>) {
  const original = sdkRuntime.query;
  const originalCheck = selfCheckRuntime.model;
  const posted: string[] = [];
  sdkRuntime.query = (() =>
    (async function* () {
      yield { type: 'result', subtype: 'success', is_error: false, result: answer, num_turns: 1, total_cost_usd: 0.01 };
    })()) as never;
  selfCheckRuntime.model = checker as never;
  const trace = new RunTrace();
  try {
    const group = { chatId: chatSeq--, title: 'T', enabled: true, enabledAt: '2026-12-01T00:00:00Z', enabledBy: 1, model: 'claude-opus-5-5', houseRules: 'Be brief.' };
    await askSecretary({ group, question: 'hi', asker: 'Alice', askerId: 1, botName: 'Sekre', trace, onAnswer: async (t: string) => void posted.push(t) } as never);
    return { posted, fields: trace.fields('answered') };
  } finally {
    sdkRuntime.query = original;
    selfCheckRuntime.model = originalCheck;
  }
}

test('log mode posts the original and logs the verdict; fix mode posts the fix; off skips it', async () => {
  const fixer = reply({ ok: false, issues: ['language'], fixed: 'Halo!' });
  const logged = await run('Hello!', fixer);
  assert.deepEqual(logged.posted, ['Hello!']);
  assert.deepEqual([logged.fields.selfCheck, logged.fields.selfCheckIssues], [['fixed'], ['language']]);
  setMode('fix');
  assert.deepEqual((await run('Hello!', fixer)).posted, ['Halo!']);
  const broken = await run('Hello!', async () => {
    throw new Error('checker down');
  });
  assert.deepEqual([broken.posted, broken.fields.selfCheck], [['Hello!'], ['error']]);
  setMode('off');
  const off = await run('Hello!', fixer);
  assert.deepEqual([off.posted, off.fields.selfCheck], [['Hello!'], undefined]);
});

test('MUST PASS: the checker runs with no tools and no MCP servers', async () => {
  const original = sdkRuntime.query;
  let seen: Record<string, unknown> | undefined;
  sdkRuntime.query = ((args: { options: Record<string, unknown> }) => {
    seen = args.options;
    return (async function* () {
      yield { type: 'result', subtype: 'success', is_error: false, result: '{"ok": true}', num_turns: 1 };
    })();
  }) as never;
  try {
    const out = await selfCheckRuntime.model('sys', 'prompt', new AbortController().signal);
    assert.equal(out, '{"ok": true}');
    assert.deepEqual([seen?.tools, seen?.allowedTools, seen?.mcpServers, seen?.maxTurns], [[], [], {}, 1]);
    assert.equal(seen?.strictMcpConfig, true);
  } finally {
    sdkRuntime.query = original;
  }
});
