import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-test-'));
process.env.CLAUDEGRAM_ENV_PATH = path.join(dataDir, 'no-such.env');
process.env.TELEGRAM_BOT_TOKEN = 'test-token';
process.env.DATA_DIR = dataDir;

const { askQwen, parseQwen, qwenUser, QWEN_COMMAND, QWEN_MAX_PROMPT } = await import('../src/secretary/qwen.js');
type Result = Awaited<ReturnType<typeof import('../src/secretary/sandbox.js').runInSandbox>>;
const result = (over: Partial<Result>): Result =>
  ({ code: 0, signal: null, timedOut: false, stdout: '', stderr: '', truncated: false, usageBytes: 0, ...over }) as Result;

test('/qwen: question, "think", and the replied-to message', () => {
  assert.equal(parseQwen('   '), undefined);
  assert.deepEqual(parseQwen('why is the sky blue?'), { prompt: 'why is the sky blue?', think: false });
  assert.deepEqual(parseQwen('think: 17*23?'), { prompt: '17*23?', think: true });
  assert.deepEqual(parseQwen('', 'a quoted message'), { prompt: 'a quoted message', think: false });
  assert.equal(parseQwen('translate this', 'halo')!.prompt, 'translate this\n\nThe message this is about:\nhalo');
  assert.equal(parseQwen('x'.repeat(QWEN_MAX_PROMPT + 50))!.prompt.length, QWEN_MAX_PROMPT);
  assert.equal(qwenUser('William N (@WilliamN40)'), 'william_n_williamn40');
  assert.equal(qwenUser('!!!'), 'owner');
});

test('/qwen: the prompt travels as data, through jobq on the jobs machine, and failures are explained', async () => {
  const calls: Array<{ command: string; env?: Record<string, string>; schedule?: unknown }> = [];
  const prompt = 'hi"; rm -rf / #$(id)';
  const ok = await askQwen(1, 2, { prompt, think: true }, 'WilliamN40', async (_c, _u, command, _t, env, schedule) => {
    calls.push({ command, env, schedule });
    return result({ stdout: '  the answer \n' });
  });
  assert.equal(ok, 'the answer');
  assert.equal(calls[0].command, QWEN_COMMAND);
  assert.ok(!calls[0].command.includes(prompt));
  assert.match(QWEN_COMMAND, /jobq run --remote .* -- python3 -I \/work\/llm\/qwen\.py "\$f"/);
  assert.deepEqual(calls[0].env, { QWEN_PROMPT: prompt, QWEN_USER: 'williamn40', QWEN_THINK: '1' });
  assert.deepEqual(calls[0].schedule, { priority: 'background', flow: 'qwen' });

  const busy = await askQwen(1, 2, { prompt: 'q', think: false }, 'x', async () =>
    result({ code: 1, stderr: '[jobq ab12] gave up after waiting 600s\n' }));
  assert.match(busy, /no answer: the jobs machine stayed busy/);
  const cut = await askQwen(1, 2, { prompt: 'q', think: false }, 'x', async () => result({ code: null, timedOut: true, stdout: 'half an answer' }));
  assert.equal(cut, 'half an answer\n\n(Local Qwen stopped early: it took too long.)');
});
