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

test('/qwen: the prompt travels as data, through jobq on the jobs machine; the result line is read; failures are explained', async () => {
  const chatId = -501;
  state.enableGroup(chatId, { title: 'Q', enabledBy: 1 });
  const calls: Array<{ command: string; env?: Record<string, string>; schedule?: unknown }> = [];
  const prompt = 'hi"; rm -rf / #$(id)';
  const ok = await q.askQwen(chatId, 2, { prompt, think: true }, 'WilliamN40', async (_c, _u, command, _t, env, schedule) => {
    calls.push({ command, env, schedule });
    return result({ stdout: 'noise\nQWEN_RESULT {"answer":"done","actions":[{"do":"note_add","text":"x"}]}\n' });
  });
  assert.deepEqual(ok, { answer: 'done', actions: [{ do: 'note_add', text: 'x' }] });
  assert.equal(calls[0].command, q.QWEN_COMMAND);
  assert.ok(!calls[0].command.includes(prompt));
  assert.match(q.QWEN_COMMAND, /jobq run --remote .* -- python3 -I \/work\/llm\/qwen\.py "\$f"/);
  assert.equal(calls[0].env!.QWEN_PROMPT, prompt);
  assert.equal(calls[0].env!.QWEN_THINK, '1');
  assert.equal(JSON.parse(calls[0].env!.QWEN_CONTEXT).asker, 'WilliamN40');
  assert.deepEqual(calls[0].schedule, { priority: 'background', flow: 'qwen' });

  const busy = await q.askQwen(chatId, 2, { prompt: 'q', think: false }, 'x', async () => result({ code: 1, stderr: '[jobq ab12] gave up after waiting 600s\n' }));
  assert.match(busy.answer, /no answer: the jobs machine stayed busy/);
  const cut = await q.askQwen(chatId, 2, { prompt: 'q', think: false }, 'x', async () => result({ code: null, timedOut: true, stdout: 'half an answer' }));
  assert.equal(cut.answer, 'half an answer\n\n(Local Qwen stopped early: it took too long.)');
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
