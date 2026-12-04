import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// Every time here is a fixed instant passed in; nothing reads the wall clock (see PR #44).
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'limit-retry-test-'));
process.env.CLAUDEGRAM_ENV_PATH = path.join(dataDir, 'no-such.env');
process.env.TELEGRAM_BOT_TOKEN = 'test-token';
process.env.DATA_DIR = dataDir;
process.env.SECRETARY_TIMEZONE = 'Asia/Singapore';

const accounts = await import('../src/secretary/accounts.js');
const limits = await import('../src/secretary/plan-limits.js');
const { collectAnswers, parkIfReadingsShowRoom } = await import('../src/secretary/agent.js');
const { RunInbox, userMessage } = await import('../src/secretary/steering.js');
const { createJobQueue } = await import('../src/secretary/job-queue.js');
const retry = await import('../src/secretary/job-retry.js');
const { continueAfterLimit, scriptAskQuestion } = await import('../src/secretary/group.js');

after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
beforeEach(() => {
  fs.rmSync(path.join(dataDir, 'plan-limits.json'), { force: true });
  fs.rmSync(path.join(dataDir, 'model-parks.json'), { force: true });
  limits.resetPlanLimitsCache();
  accounts.clearModelParks();
});

// Readings must be "now" for the account's windows to count as open: everything uses this instant.
const NOW = Date.parse('2026-12-04T07:22:00Z'); // 15:22 in Singapore, when dev07 died
const inHours = (h: number) => Math.floor(NOW / 1000) + h * 3600;
const ENV = { CLAUDE_CODE_OAUTH_TOKEN: 'tok-1', CLAUDE_CODE_OAUTH_TOKEN_2: 'tok-2', CLAUDE_CODE_OAUTH_TOKEN_5: 'tok-5', PATH: '/usr/bin' };
const FABLE = 'claude-fable-5-2';

const run = () => {
  const inbox = new RunInbox();
  inbox.start(userMessage('q'));
  return inbox;
};
async function* stream(items: Array<Record<string, unknown>>) {
  for (const item of items) yield item as never;
}

test('model family of a model id', () => {
  assert.equal(accounts.modelFamily(FABLE), 'fable');
  assert.equal(accounts.modelFamily('claude-opus-5-5'), 'opus');
  assert.equal(accounts.modelFamily('claude-haiku-5-5'), 'haiku');
  assert.equal(accounts.modelFamily(undefined), undefined);
});

test('a park lasts until the reset Claude gave, if believable, else the default hour', () => {
  assert.equal(accounts.modelParkUntil(NOW + 3 * 3600_000, NOW), NOW + 3 * 3600_000);
  assert.equal(accounts.modelParkUntil(undefined, NOW), NOW + accounts.MODEL_PARK_MS);
  assert.equal(accounts.modelParkUntil(NOW - 1000, NOW), NOW + accounts.MODEL_PARK_MS, 'a reset in the past is not believed');
  assert.equal(accounts.modelParkUntil(NOW + 30 * 86_400_000, NOW), NOW + accounts.MODEL_PARK_MS, 'nor one a month away');
});

test('a model limit the readings do not show parks the account for that model only (dev07, 4 Dec)', async () => {
  // Account 5's readings: plenty of room (as plan-limits.json showed at 15:22).
  limits.recordRateLimit({ unifiedWindows: { five_hour: { utilization: 0, resetsAt: inHours(3), status: 'allowed' }, seven_day: { utilization: 0.03, resetsAt: inHours(100), status: 'allowed' } } }, new Date(NOW), 5);
  let caught: InstanceType<typeof accounts.PlanLimitError> | undefined;
  await assert.rejects(
    collectAnswers(
      stream([
        { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'seven_day_opus', resetsAt: inHours(20) } },
        { type: 'result', subtype: 'success', is_error: true, result: "You've hit your usage limit", num_turns: 1 },
      ]),
      run(),
      async () => {},
      5,
    ),
    (error: Error) => {
      caught = error as InstanceType<typeof accounts.PlanLimitError>;
      return error.name === 'PlanLimitError';
    },
  );
  assert.equal(caught!.limitType, 'seven_day_opus');
  assert.equal(caught!.resetsAt, inHours(20) * 1000);
  assert.equal(limits.limitedUntil(5, NOW), undefined, 'the readings still show room: the old code kept offering it');

  assert.equal(parkIfReadingsShowRoom(5, FABLE, caught!, NOW), true);
  assert.equal(accounts.modelParkedUntil(5, FABLE, NOW), inHours(20) * 1000);
  assert.equal(accounts.modelParkedUntil(5, 'claude-haiku-5-5', NOW), undefined, 'other models may still use it');

  // The picker, with account 1 (always listed) already tried: only account 5 is left.
  const only5 = { CLAUDE_CODE_OAUTH_TOKEN_5: 'tok-5' };
  const tried = new Set([1]);
  assert.equal(accounts.pickAccount(tried, NOW, only5, { kind: 'job', model: FABLE }), undefined, 'no Fable run on 5');
  assert.equal(accounts.pickAccount(tried, NOW, only5, { kind: 'answer', model: 'claude-haiku-5-5' })?.index, 5, 'Haiku still runs there');
  assert.equal(accounts.pickAccount(tried, NOW + 21 * 3600_000, only5, { kind: 'job', model: FABLE })?.index, 5, 'back after the reset');

  // Kept on disk: a restart does not forget it.
  accounts.clearModelParks();
  assert.equal(accounts.modelParkedUntil(5, FABLE, NOW), inHours(20) * 1000);
  assert.match(accounts.describeModelParks(NOW), /account 5: no fable runs until/);
});

test('a limit the readings do show is not parked twice (the account is skipped anyway)', async () => {
  await assert.rejects(
    collectAnswers(
      stream([
        { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', utilization: 1, resetsAt: inHours(1) } },
        { type: 'result', subtype: 'success', is_error: true, result: "You've hit your 5-hour limit", num_turns: 1 },
      ]),
      run(),
      async () => {},
      2,
    ),
    { name: 'PlanLimitError' },
  );
  assert.ok(limits.limitedUntil(2, NOW) !== undefined);
  assert.equal(parkIfReadingsShowRoom(2, FABLE, new accounts.PlanLimitError('x', 2), NOW), false);
  assert.equal(accounts.modelParkedUntil(2, FABLE, NOW), undefined);
  assert.equal(accounts.describeModelParks(NOW), '');
});

test('the picker moves a Fable run to another account once one is parked for Fable', () => {
  const room = (account: number) =>
    limits.recordRateLimit({ unifiedWindows: { five_hour: { utilization: 0.1, resetsAt: inHours(3), status: 'allowed' }, seven_day: { utilization: 0.1, resetsAt: inHours(100), status: 'allowed' } } }, new Date(NOW), account);
  room(1);
  room(2);
  room(5);
  const first = accounts.pickAccount(new Set(), NOW, ENV, { kind: 'job', model: FABLE })!.index;
  accounts.parkAccountForModel(first, FABLE, NOW + 3600_000, NOW);
  const second = accounts.pickAccount(new Set(), NOW, ENV, { kind: 'job', model: FABLE })!.index;
  assert.notEqual(second, first, 'the retry lands on a different account');
});

test('retries back off 2, 10, 30 min, then the job gives up', () => {
  assert.equal(retry.MAX_LIMIT_RETRIES, 3);
  assert.deepEqual([1, 2, 3].map(retry.limitRetryDelay), [2 * 60_000, 10 * 60_000, 30 * 60_000]);
  assert.equal(retry.shortDuration(30 * 60_000), '30 min');
  assert.equal(retry.shortDuration(90 * 60_000), '1 h 30 min');
});

test('a requeued job may not start before its back-off', () => {
  const at = new Date(NOW);
  const job = {
    id: '94ec',
    chatId: -1,
    title: 'PALE ATLAS dev07',
    instruction: 'do it',
    asker: 'Parvez (@haenemn)',
    askerName: 'Scheduled task 0fd4',
    state: 'running' as const,
    queuedAt: at.toISOString(),
  };
  const first = continueAfterLimit(job, false, at);
  assert.equal(first.limitRetries, 1);
  assert.equal(first.instruction, 'do it', 'nothing done yet: the same job again');
  assert.equal(Date.parse(first.notBefore!), NOW + 2 * 60_000);
  const second = continueAfterLimit(first, true, at);
  assert.equal(Date.parse(second.notBefore!), NOW + 10 * 60_000);
  assert.match(second.instruction, /^Continue the background job/);
  assert.notEqual(second.id, first.id);
});

test('the job queue holds a backing-off job without blocking the ones behind it', async () => {
  let clock = NOW;
  const started: string[] = [];
  const finish = new Map<string, () => void>();
  const q = createJobQueue<{ id: string; chatId: number; notBefore?: number }>({
    maxRunning: 2,
    maxWaiting: 5,
    now: () => clock,
    readyAt: (job) => job.notBefore,
    run: (job) => {
      started.push(job.id);
      return new Promise<void>((resolve) => finish.set(job.id, resolve));
    },
  });
  assert.deepEqual(q.submit({ id: 'retry', chatId: 1, notBefore: NOW + 120_000 }), { state: 'queued', ahead: 0 }, 'not yet, even with room');
  assert.deepEqual(q.submit({ id: 'fresh', chatId: 1 }), { state: 'started', ahead: 0 }, 'a waiting retry does not block a fresh job');
  q.pump();
  assert.deepEqual(started, ['fresh']);
  clock = NOW + 119_000;
  q.pump();
  assert.deepEqual(started, ['fresh'], 'still backing off');
  clock = NOW + 120_000;
  q.pump();
  assert.deepEqual(started, ['fresh', 'retry'], 'starts once its time has come');
  assert.deepEqual(q.counts(1), { running: 2, waiting: 0 });
});

test('the final notice tags the asker and says what happened', () => {
  assert.equal(retry.mentionOf('William N (@WilliamN40)'), '@WilliamN40');
  assert.equal(retry.mentionOf('Scheduled task 0fd4'), undefined);
  const text = retry.limitGiveUpNotice({ title: 'PALE ATLAS dev07', asker: 'Parvez (@haenemn)', limitRetries: 3 }, 'All usage used up');
  assert.match(text, /^⚠️ @haenemn The background job "PALE ATLAS dev07" did not finish/);
  assert.match(text, /4 time\(s\) \(retried after 2 min, 10 min, 30 min\)/);
  assert.match(retry.failureNotice({ title: 't', asker: 'x' }, 'boom'), /^⚠️ The background job "t" did not finish: boom$/);
  assert.match(retry.limitPauseNotice('t', 600_000), /in about 10 min/);
});

test('a scheduled script\'s ask names the script and allows an empty answer', () => {
  const q = scriptAskQuestion('pale-atlas-ops/loop/watchdog.py', { id: 'e636', createdBy: 'William N (@WilliamN40)' }, 'restart dev07');
  assert.match(q, /scheduled script pale-atlas-ops\/loop\/watchdog\.py \(e636, set by William N \(@WilliamN40\)\)/);
  assert.match(q, /instruction: restart dev07/);
  assert.match(q, /empty final answer/);
});
