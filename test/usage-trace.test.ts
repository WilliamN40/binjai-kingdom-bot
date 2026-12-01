import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-trace-test-'));
process.env.CLAUDEGRAM_ENV_PATH = path.join(dataDir, 'no-such.env');
process.env.TELEGRAM_BOT_TOKEN = 'test-token';
process.env.DATA_DIR = dataDir;
process.env.SECRETARY_TIMEZONE = 'Asia/Singapore';

const { RunTrace, failureOutcome, successOutcome } = await import('../src/secretary/run-trace.js');
const usage = await import('../src/secretary/usage.js');
const { buildSecretaryOptions, collectAnswers } = await import('../src/secretary/agent.js');
const { RunInbox, userMessage } = await import('../src/secretary/steering.js');
const skills = await import('../src/secretary/skills.js');
const { groupDir } = await import('../src/secretary/transcript.js');

after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

test('a run trace counts tools, skills once each, and failed or blocked calls once per call', () => {
  const trace = new RunTrace();
  trace.allowed('Skill', { skill: 'group-skills:food-and-bookings' });
  trace.allowed('Skill', { skill: 'food-and-bookings' });
  trace.allowed('Skill', { skill: 'sg-transport' });
  trace.allowed('run_command', { command: 'echo secret-thing' });
  trace.allowed('run_command');
  trace.allowed('Grep');
  trace.failed('run_command', 'tu_1');
  trace.failed('run_command', 'tu_1'); // PostToolUse and PostToolUseFailure for one call
  trace.blocked('Bash', 'tu_2');
  trace.blocked('Bash', 'tu_2'); // the guard and PermissionDenied for one call
  trace.model = 'claude-opus-5-5';
  trace.effort = 'high';
  trace.account = 2;

  const fields = trace.fields('answered');
  assert.deepEqual(fields, {
    outcome: 'answered',
    skills: ['food-and-bookings', 'sg-transport'],
    tools: { Skill: 3, run_command: 2, Grep: 1 },
    failed: { run_command: 1 },
    blocked: { Bash: 1 },
    model: 'claude-opus-5-5',
    effort: 'high',
    account: 2,
  });
  assert.doesNotMatch(JSON.stringify(fields), /secret-thing/, 'tool inputs never reach the log');
  assert.deepEqual(new RunTrace().fields('empty'), { outcome: 'empty' }, 'empty parts are left out');
});

test('how a run ended: answered, empty, usage limit, timeout, stopped, error', () => {
  const trace = new RunTrace();
  assert.equal(successOutcome(trace, ''), 'empty');
  assert.equal(successOutcome(trace, 'hello'), 'answered');
  trace.postedAnswers = 1;
  assert.equal(successOutcome(trace, ''), 'answered', 'answers posted along the way count');

  const limit = Object.assign(new Error('out of usage'), { name: 'PlanLimitError' });
  assert.equal(failureOutcome(limit, false), 'usage_limit');
  assert.equal(failureOutcome(new Error('The question took too long and was stopped.'), true), 'timeout');
  assert.equal(failureOutcome(new Error('Stopped.'), true), 'stopped');
  assert.equal(failureOutcome(new Error('boom'), false), 'error');
});

test('usage lines carry the new fields, stay small, and /usage still reads old and new lines alike', () => {
  const chatId = -1009001;
  const trace = new RunTrace();
  trace.allowed('Skill', { skill: 'group-skills:record-research' });
  for (let i = 0; i < 6; i++) trace.allowed('run_command');
  trace.allowed('telegram');
  trace.allowed('Grep');
  trace.allowed('Read');
  trace.failed('run_command', 'x');
  trace.model = 'claude-opus-5-5';
  trace.effort = 'high';
  trace.account = 1;
  trace.postedAnswers = 1;

  const base = { kind: 'ask' as const, userId: 42, name: 'Alice', msg: 32896, thread: 31714 };
  const line = usage.usageOfRun(base, { costUsd: 0.5, turns: 7, durationMs: 61_400, text: 'the answer text', trace }, new Date('2026-12-02T00:00:00Z'));
  assert.equal(line.outcome, 'answered');
  assert.equal(line.msg, 32896);
  assert.equal(line.thread, 31714);
  assert.deepEqual(line.skills, ['record-research']);
  assert.equal(line.tools?.run_command, 6);
  assert.deepEqual(line.failed, { run_command: 1 });
  assert.equal(line.account, 1);
  assert.equal(line.seconds, 61);
  assert.doesNotMatch(JSON.stringify(line), /the answer text/, 'no message text in the log');

  const old = { t: line.t, kind: 'ask', userId: 42, name: 'Alice', costUsd: 0.5, seconds: 61, turns: 7 };
  const extra = JSON.stringify(line).length - JSON.stringify(old).length;
  assert.ok(extra <= 320, `about 300 bytes extra per line, got ${extra}`);

  const failedTrace = new RunTrace();
  failedTrace.allowed('run_command');
  failedTrace.turns = 3;
  failedTrace.costUsd = 0.2;
  failedTrace.account = 2;
  const started = Date.parse('2026-12-02T00:00:00Z') - 1_800_000;
  const timedOut = usage.usageOfFailure(
    { kind: 'job', userId: 42, name: 'Alice', msg: 1, ref: 'ab12' },
    failedTrace,
    new Error('The question took too long and was stopped.'),
    true,
    started,
    new Date('2026-12-02T00:00:00Z'),
  );
  assert.equal(timedOut.outcome, 'timeout');
  assert.equal(timedOut.seconds, 1800);
  assert.equal(timedOut.turns, 3, 'turns and cost seen before the failure are kept');
  assert.equal(timedOut.costUsd, 0.2);
  assert.equal(timedOut.ref, 'ab12');
  assert.ok(!('thread' in timedOut), 'absent fields are left out, not written as null');

  // An old-style line, a new one and a failed one: /usage totals all three the same way as before.
  const now = new Date();
  fs.mkdirSync(groupDir(chatId), { recursive: true });
  fs.writeFileSync(
    path.join(groupDir(chatId), 'usage.jsonl'),
    [{ ...old, t: now.toISOString() }, { ...line, t: now.toISOString() }, { ...timedOut, t: now.toISOString() }].map((e) => JSON.stringify(e)).join('\n') + '\n',
  );
  const { rows, total } = usage.summarizeUsage(chatId, 7, new Date(now.getTime() + 1000));
  assert.equal(total.runs, 3);
  assert.equal(Math.round(total.costUsd * 100), 120);
  assert.deepEqual(
    rows.map((r) => [r.name, r.runs]),
    [['Alice', 3]],
  );
});

test("the run's hooks feed the trace: allowed tools and skills, guard blocks, failures and permission denials", async () => {
  const built = skills.buildSkillsPlugin('group_trace', [{ dir: 'record-research', text: '---\nname: record-research\ndescription: Use when testing.\n---\n\nDo it.\n' }])!;
  const group = { chatId: -1009002, title: 'T', enabled: true, enabledAt: '2026-12-01T00:00:00Z', enabledBy: 1, model: 'claude-sonnet-5-5', effort: 'medium' };
  const trace = new RunTrace();
  const toolsUsed: string[] = [];
  const options = buildSecretaryOptions({ group, question: 'q', asker: 'Alice', askerId: 1, botName: 'Sekre', trace } as never, new AbortController(), toolsUsed, built);
  assert.equal(trace.model, 'claude-sonnet-5-5');
  assert.equal(trace.effort, 'medium');

  const signal = new AbortController().signal;
  const run = async (event: string, input: Record<string, unknown>) => {
    for (const matcher of (options.hooks as Record<string, { hooks: ((i: unknown, id: string | undefined, o: unknown) => Promise<unknown>)[] }[]>)[event] ?? []) {
      for (const hook of matcher.hooks) await hook({ hook_event_name: event, session_id: 's', transcript_path: '', cwd: '', ...input }, input.tool_use_id as string, { signal });
    }
  };

  await run('PreToolUse', { tool_name: 'Skill', tool_input: { skill: 'group-skills:record-research' }, tool_use_id: 'a' });
  await run('PreToolUse', { tool_name: 'Grep', tool_input: { pattern: 'x' }, tool_use_id: 'b' });
  await run('PreToolUse', { tool_name: 'Skill', tool_input: { skill: 'update-config' }, tool_use_id: 'c' });
  await run('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'ls' }, tool_use_id: 'd' });
  await run('PermissionDenied', { tool_name: 'Bash', tool_input: {}, tool_use_id: 'd', reason: 'no' });
  await run('PostToolUse', { tool_name: 'mcp__secretary__run_command', tool_input: {}, tool_response: { isError: true, content: [] }, tool_use_id: 'e' });
  await run('PostToolUse', { tool_name: 'Grep', tool_input: {}, tool_response: { content: 'fine' }, tool_use_id: 'b' });
  await run('PostToolUseFailure', { tool_name: 'Read', tool_input: {}, error: 'ENOENT', tool_use_id: 'f' });
  await run('PostToolUseFailure', { tool_name: 'Read', tool_input: {}, error: 'interrupted', is_interrupt: true, tool_use_id: 'g' });

  const fields = trace.fields('answered');
  assert.deepEqual(fields.skills, ['record-research']);
  assert.deepEqual(fields.tools, { Grep: 1, Skill: 1 });
  assert.deepEqual(fields.blocked, { Bash: 1, Skill: 1 });
  assert.deepEqual(fields.failed, { Read: 1, run_command: 1 }, 'an interrupt (/stop) is not a tool failure');
  assert.deepEqual(toolsUsed, ['Skill', 'Grep'], 'toolsUsed still lists the allowed calls');
});

test('collectAnswers hands the turns and cost to the trace as they come', async () => {
  const trace = new RunTrace();
  async function* stream() {
    yield { type: 'result', subtype: 'success', is_error: false, result: 'hi', num_turns: 4, total_cost_usd: 0.3 } as never;
  }
  const inbox = new RunInbox();
  inbox.start(userMessage('q'));
  const done = await collectAnswers(stream(), inbox, async () => {}, 2, trace);
  assert.equal(done.turns, 4);
  assert.equal(trace.turns, 4);
  assert.equal(trace.costUsd, 0.3);
});

test('usage: scheduled task names are short readable titles, not cut mid-word', () => {
  // Old usage lines kept only the first 40 characters of the instruction.
  assert.equal(usage.taskTitle('Follow internships/instructions.md in yo'), 'internships');
  assert.equal(usage.taskTitle('Follow lunch/instructions.md in your workspace and post the result.'), 'lunch');
  assert.equal(usage.taskTitle('Ian pool full sync for William N (@Willi'), 'Ian pool full sync for William N');
  assert.equal(usage.taskTitle('Knowledge factory nightly curator (set up 1 Dec 2026 for Parvez'), 'Knowledge factory nightly curator');
  assert.equal(usage.taskTitle('SALAI lunch reminder, Wed 2 Dec 12:30, SALAI, 5 Dunlop St (Little India)'), 'SALAI lunch reminder');
  assert.equal(usage.taskTitle('Post a recap of the past week'), 'Post a recap of the past week');
  const long = usage.taskTitle('Every morning check the weather forecast for Buona Vista and post it here with a joke');
  assert.ok(long.endsWith('…') && long.length <= 49 && !/\s…$/.test(long), long);
});

test('usage: one row per schedule id, labelled with its title and id', () => {
  const chatId = -100777;
  const t = new Date().toISOString();
  usage.logUsage(chatId, { t, kind: 'task', name: 'Follow internships/instructions.md in yo', costUsd: 1, seconds: 60, turns: 3, ref: 'f260' });
  usage.logUsage(chatId, { t, kind: 'task', name: 'Follow internships/instructions.md in your workspace and post the result.', costUsd: 2, seconds: 60, turns: 3, ref: 'f260' });
  usage.logUsage(chatId, { t, kind: 'digest', name: 'digest', costUsd: 0.1, seconds: 5, turns: 1 });
  const { rows } = usage.summarizeUsage(chatId, 7);
  const task = rows.find((row) => row.name.startsWith('Scheduled task'));
  assert.equal(task?.name, 'Scheduled task: internships [f260]');
  assert.equal(task?.runs, 2);
  assert.equal(rows.filter((row) => row.name.startsWith('Scheduled task')).length, 1);
});
