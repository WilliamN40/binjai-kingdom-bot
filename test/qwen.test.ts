import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-test-'));
process.env.CLAUDEGRAM_ENV_PATH = path.join(dataDir, 'no-such.env');
process.env.TELEGRAM_BOT_TOKEN = 'test-token';
process.env.DATA_DIR = dataDir;

const q = await import('../src/secretary/qwen.js');
const state = await import('../src/secretary/state.js');
const transcript = await import('../src/secretary/transcript.js');
type Result = Awaited<ReturnType<typeof import('../src/secretary/sandbox.js').runInSandbox>>;
const result = (over: Partial<Result>): Result =>
  ({ code: 0, signal: null, timedOut: false, stdout: '', stderr: '', truncated: false, usageBytes: 0, ...over }) as Result;

test('/qwen: task, "think", and the replied-to message', () => {
  assert.equal(q.parseQwen('   '), undefined);
  assert.deepEqual(q.parseQwen('why is the sky blue?'), { prompt: 'why is the sky blue?', think: false });
  assert.deepEqual(q.parseQwen('think: 17*23?'), { prompt: '17*23?', think: true });
  assert.deepEqual(q.parseQwen('', 'a quoted message'), { prompt: 'a quoted message', think: false });
  assert.equal(q.parseQwen('translate this', 'halo')!.prompt, 'translate this\n\nThe message this is about:\nhalo');
  assert.equal(q.parseQwen('x'.repeat(q.QWEN_MAX_PROMPT + 50))!.prompt.length, q.QWEN_MAX_PROMPT);
  assert.equal(q.qwenUser('William N (@WilliamN40)'), 'william_n_williamn40');
  assert.equal(q.qwenUser('!!!'), 'owner');
});

test('/qwen: started in the background (the runner ends commands after 5 min), then polled; the prompt travels as data', async () => {
  const chatId = -501;
  state.enableGroup(chatId, { title: 'Q', enabledBy: 1 });
  const calls: Array<{ command: string; env?: Record<string, string>; schedule?: unknown }> = [];
  const prompt = 'hi"; rm -rf / #$(id)';
  const polls = [
    '@@RUNNING\n{"stage":"loading"}\n@@READ \n@@ERR\n[jobq ab12cd] running in the jobs machine\n',
    '@@RUNNING\n{"stage":"thinking","step":1}\n@@READ progress = 0.42\n@@ERR\n',
    '@@RUNNING\n{"stage":"tool","step":2,"tool":"shell","detail":"ls /work/skills"}\n@@READ progress = 1.00\n@@ERR\n',
    '@@RC 0\nnoise\nQWEN_RESULT {"answer":"done","actions":[{"do":"note_add","text":"x"}]}\n@@ERR\n[jobq ab12cd] running in the jobs machine\n',
  ];
  const seen: string[] = [];
  const ok = await q.askQwen(chatId, 2, { prompt, think: true }, 'WilliamN40', {
    runId: 'abc123abc123',
    pollMs: 1,
    onProgress: (t) => seen.push(t),
    run: async (_c, _u, command, timeout, env, schedule) => {
      calls.push({ command, env, schedule });
      assert.ok(timeout <= 30, 'every command is short');
      return result({ stdout: command === q.QWEN_START ? 'started\n' : polls.shift()! });
    },
  });
  assert.deepEqual(ok, { answer: 'done', actions: [{ do: 'note_add', text: 'x' }] });
  assert.equal(calls[0].command, q.QWEN_START);
  assert.ok(!q.QWEN_START.includes(prompt));
  assert.match(q.QWEN_START, /setsid bash -c 'env -u QWEN_PROMPT QWEN_DEADLINE_S=10620 jobq run --remote .* --timeout 10800 -- python3 -I \/work\/llm\/qwen\.py "\$0\.prompt"/);
  assert.equal(calls[0].env!.QWEN_PROMPT, prompt);
  assert.equal(calls[0].env!.QWEN_RUN, 'abc123abc123');
  assert.equal(calls[0].env!.QWEN_THINK, '1');
  assert.equal(JSON.parse(calls[0].env!.QWEN_CONTEXT).asker, 'WilliamN40');
  assert.deepEqual(calls[1].env, { QWEN_RUN: 'abc123abc123' });
  assert.deepEqual(calls[0].schedule, { priority: 'background', flow: 'qwen' });
  assert.deepEqual(seen, ['loading the model (about 30 s)', 'reading your message (42% read)', 'step 2: shell (ls /work/skills)']);
  assert.match(q.newQwenRun(), /^[0-9a-f]{12}$/);
});

test('/qwen: why a run ended without an answer', async () => {
  assert.equal(q.failureReason(1, '[jobq ab12] gave up after waiting 600s\n', false), 'the jobs machine stayed busy with other jobs for 10 minutes');
  assert.equal(q.failureReason(137, '[jobq ab12] running in the jobs machine\n[jobq ab12] killed: used 9600 MB, over its 9500 MB limit\n', false), 'jobq stopped it: used 9600 MB, over its 9500 MB limit');
  assert.equal(q.failureReason(143, '[jobq ab12] running in the jobs machine\n', false), 'it was stopped');
  assert.equal(q.failureReason(1, '[jobq ab12] running in the jobs machine\nTraceback\nRuntimeError: llama-server exited (1)\n', false), 'RuntimeError: llama-server exited (1)');
  const stopped = await q.askQwen(-501, 2, { prompt: 'q', think: false }, 'x', {
    pollMs: 1,
    run: async (_c, _u, command) => result({ stdout: command === q.QWEN_START ? 'started' : '@@RC 143\n@@ERR\n[jobq ab12] running in the jobs machine\n' }),
  });
  assert.equal(stopped.answer, 'Local Qwen gave no answer: it was stopped.');
  const noStart = await q.askQwen(-501, 2, { prompt: 'q', think: false }, 'x', { run: async () => result({ code: 1, stderr: 'mkdir: Permission denied' }) });
  assert.equal(noStart.answer, 'Local Qwen could not start: mkdir: Permission denied.');
});

test('/qwen changes: only the fixed list, each checked, reported, and undone', () => {
  const chatId = -502;
  state.enableGroup(chatId, { title: 'Q2', enabledBy: 1 });
  transcript.appendNote(chatId, 'old note', 'someone');
  state.updateGroupSettings(chatId, { houseRules: 'be brief' });
  const { lines, undo } = q.applyQwenActions(
    chatId,
    [
      { do: 'note_add', text: 'new  note\nfrom qwen' },
      { do: 'note_edit', number: 1, text: 'edited' },
      { do: 'house_rules_set', text: 'be very brief' },
      { do: 'setting_set', name: 'effort', value: 'max' },
      { do: 'setting_set', name: 'effort', value: 'turbo' },
      { do: 'setting_set', name: 'managers', value: '123' },
      { do: 'wallet_pay', amount: 1000 },
      { do: 'house_rules_set', text: 'x'.repeat(3001) },
    ],
    'William via /qwen',
  );
  assert.equal(transcript.listNotes(chatId).length, 2);
  assert.equal(transcript.listNotes(chatId)[1].text, 'new note from qwen');
  assert.equal(transcript.listNotes(chatId)[0].text, 'edited (edited by William via /qwen)');
  assert.equal(state.getGroup(chatId)!.houseRules, 'be very brief');
  assert.equal(state.getGroup(chatId)!.effort, 'max');
  assert.equal(lines.filter((l) => l.startsWith('⛔')).length, 4);
  assert.ok(lines.some((l) => /wallet_pay.*not a change/.test(l)));

  const done = q.undoQwen(chatId, undo);
  assert.deepEqual(transcript.listNotes(chatId).map((n) => n.text), ['old note']);
  assert.equal(state.getGroup(chatId)!.houseRules, 'be brief');
  assert.equal(state.getGroup(chatId)!.effort, undefined);
  assert.ok(done.includes('memory notes') && done.includes('house rules') && done.includes('effort'));
});

test('/qwen record edits: transcript, digests and notes only, each undone from its copy', () => {
  const chatId = -503;
  state.enableGroup(chatId, { title: 'Q3', enabledBy: 1 });
  const dir = transcript.groupDir(chatId);
  fs.mkdirSync(path.join(dir, 'transcript'), { recursive: true });
  const day = path.join(dir, 'transcript', '2026-12-03.txt');
  fs.writeFileSync(day, '[10:00] A: hello\n[10:01] B: typo here\n');
  const { lines, undo } = q.applyQwenActions(
    chatId,
    [
      { do: 'record_edit', path: 'transcript/2026-12-03.txt', find: 'typo here', replace: 'fixed' },
      { do: 'record_append', path: '/record/digests/week.md', text: 'summary line' },
      { do: 'record_edit', path: 'transcript/2026-12-03.txt', find: 'nope', replace: 'x' },
      { do: 'record_write', path: 'hooks.json', content: '[]' },
      { do: 'record_write', path: 'transcript/../hooks.json', content: '[]' },
    ],
    'William via /qwen',
  );
  assert.equal(fs.readFileSync(day, 'utf8'), '[10:00] A: hello\n[10:01] B: fixed\n');
  assert.equal(fs.readFileSync(path.join(dir, 'digests', 'week.md'), 'utf8'), 'summary line\n');
  assert.equal(lines.filter((l) => l.startsWith('⛔')).length, 3);
  assert.ok(!fs.existsSync(path.join(dir, 'hooks.json')));
  q.undoQwen(chatId, undo);
  assert.equal(fs.readFileSync(day, 'utf8'), '[10:00] A: hello\n[10:01] B: typo here\n');
  assert.ok(!fs.existsSync(path.join(dir, 'digests', 'week.md')));
});
