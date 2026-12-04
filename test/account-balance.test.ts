import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'account-balance-test-'));
process.env.CLAUDEGRAM_ENV_PATH = path.join(dataDir, 'no-such.env');
process.env.TELEGRAM_BOT_TOKEN = 'test-token';
process.env.DATA_DIR = dataDir;
process.env.SECRETARY_TIMEZONE = 'Asia/Singapore';
process.env.CLAUDE_MODEL = 'claude-opus-5-5';
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'tok-one';
process.env.CLAUDE_CODE_OAUTH_TOKEN_2 = 'tok-two';
delete process.env.SECRETARY_MODEL;
delete process.env.SECRETARY_MODEL_ROUTER;

const { config } = await import('../src/config.js');
const accounts = await import('../src/secretary/accounts.js');
const limits = await import('../src/secretary/plan-limits.js');
const refresh = await import('../src/secretary/usage-refresh.js');
const { askSecretary, sdkRuntime } = await import('../src/secretary/agent.js');
const { RunTrace } = await import('../src/secretary/run-trace.js');

after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

const DEFAULT_BAND = config.SECRETARY_ACCOUNT_WEEKLY_BAND;

const NOW = Date.parse('2026-12-04T01:30:00Z'); // Fri 09:30 in Singapore
const DAY = 86_400;
const at = (hoursFromNow: number) => Math.floor(NOW / 1000) + hoursFromNow * 3600;
const ENV3 = { CLAUDE_CODE_OAUTH_TOKEN: 'a', CLAUDE_CODE_OAUTH_TOKEN_2: 'b', CLAUDE_CODE_OAUTH_TOKEN_3: 'c' };
const ENV4 = { ...ENV3, CLAUDE_CODE_OAUTH_TOKEN_4: 'd' };

/**
 * Sets account `n`'s readings: weekly use and how many days into its week, 5-hour use. By default
 * the same weekly reading also came 7 hours ago (steady: no use since, so the projected leftover
 * is simply what is unused); `steady: false` records only the reading now.
 */
function reading(n: number, week: { used: number; day: number } | undefined, five = 0.1, steady = true) {
  const windows: Record<string, unknown> = { five_hour: { utilization: five, resetsAt: at(3), status: 'allowed' } };
  if (week) windows.seven_day = { utilization: week.used, resetsAt: Math.floor(NOW / 1000) + Math.round((7 - week.day) * DAY), status: 'allowed' };
  if (week && steady && week.day * 24 > 7) limits.recordRateLimit({ unifiedWindows: { seven_day: windows.seven_day } }, new Date(NOW - 7 * 3600_000), n);
  limits.recordRateLimit({ unifiedWindows: windows }, new Date(NOW), n);
}

function plans(p: Record<number, string>) {
  fs.writeFileSync(path.join(dataDir, 'claude-account-plans.json'), JSON.stringify(p));
}

beforeEach(() => {
  fs.rmSync(path.join(dataDir, 'plan-limits.json'), { force: true });
  fs.rmSync(path.join(dataDir, 'plan-limits-history.json'), { force: true });
  limits.resetPlanLimitsCache();
  accounts.clearHolds();
  refresh.resetRefreshState();
  plans({});
  (config as { SECRETARY_ACCOUNT_WEEKLY_BAND: number }).SECRETARY_ACCOUNT_WEEKLY_BAND = 0;
});

const pick = (env: NodeJS.ProcessEnv, need: Parameters<typeof accounts.pickAccount>[3] = {}) => accounts.pickAccount(new Set(), NOW, env, need)?.index;

test('weekly pace: use minus the share of the week gone by, in percentage points', () => {
  reading(1, { used: 0.43, day: 3 });
  reading(2, { used: 0.1, day: 5 });
  reading(3, undefined);
  assert.ok(Math.abs(accounts.weeklyPace(1, NOW)! - 0.14) < 1, 'day 3 of 7 at 43%: on pace');
  assert.ok(Math.abs(accounts.weeklyPace(2, NOW)! + 61.4) < 1, 'day 5 at 10%: 61 pp behind');
  assert.equal(accounts.weeklyPace(3, NOW), undefined, 'no weekly reading');
});

test('awake accounts first, the one projected to leave the most unused at its reset first', () => {
  reading(1, { used: 0.5, day: 3 });
  reading(2, { used: 0.2, day: 5 });
  reading(3, { used: 0.3, day: 4 });
  assert.equal(pick(ENV3), 2, 'no rate known yet: leftover = what is unused, 80% beats 70% and 50%');
  assert.match(accounts.explainPick(new Set(), NOW, ENV3)!.why, /^awake, leftover ~80% at reset/);
  // Account 2 rose 20 pp in the last 12 h: at that pace it uses its last 80% in the 48 h left.
  limits.recordRateLimit({ unifiedWindows: { seven_day: { utilization: 0, resetsAt: Math.floor(NOW / 1000) + 2 * DAY } } }, new Date(NOW - 12 * 3600_000), 2);
  reading(2, { used: 0.2, day: 5 });
  const left2 = accounts.projectedLeftover(2, NOW, [1, 2, 3])!;
  assert.equal(left2.rate, 'own 24 h');
  assert.ok(left2.share < 0.01, `on pace to use it all (${left2.share})`);
  assert.equal(pick(ENV3), 3, 'now account 3 (70% left, no rate of its own) is most at risk');
  // A Max account's leftover weighs 5×: half a Max week left beats 70% of a Pro week.
  plans({ 1: 'Max' });
  assert.equal(pick(ENV3), 1);
});

test('own rates need 6 h of readings; else the week average; the bot-wide rate only for fresh weeks', () => {
  // Account 1 rose 0.3 of a week in the last 30 h; account 2 has only one reading.
  limits.recordRateLimit({ unifiedWindows: { seven_day: { utilization: 0.1, resetsAt: Math.floor(NOW / 1000) + 3 * DAY } } }, new Date(NOW - 30 * 3600_000), 1);
  reading(1, { used: 0.4, day: 4 });
  reading(2, { used: 0.5, day: 5 }, 0.1, false);
  assert.ok(Math.abs(accounts.groupWeeklyRate(NOW) - 0.01) < 1e-9, '0.3 in 30 h = 1% of a Pro week per hour');
  const left = accounts.projectedLeftover(2, NOW, [1, 2])!;
  assert.equal(left.rate, 'own week', 'one reading: its own average over the 120 h its week has run');
  assert.ok(Math.abs(left.share - (0.5 - (0.5 / 120) * 48)) < 1e-9, `${left.share}`);
  assert.ok(Math.abs(left.perHour - left.share / 48) < 1e-9, 'leftover per hour to the reset');
  // A week that began 12 h ago began at 0%: that is its own rate.
  reading(3, { used: 0.12, day: 0.5 });
  const fresh = accounts.projectedLeftover(3, NOW, [1, 2, 3])!;
  assert.equal(fresh.rate, 'own 24 h');
  assert.ok(Math.abs(fresh.share - Math.max(0, 0.88 - 0.01 * 156)) < 1e-9);
  // A week that began 1 h ago at 2% is not "on pace to use it all": the bot rate stands in.
  limits.recordRateLimit({ unifiedWindows: { seven_day: { utilization: 0.02, resetsAt: Math.floor(NOW / 1000) + 7 * DAY - 3600 } } }, new Date(NOW), 4);
  assert.equal(accounts.ownWeeklyRate(4, NOW), undefined);
  assert.equal(accounts.weekAverageRate(4, NOW), undefined);
  const young = accounts.projectedLeftover(4, NOW, [1, 2, 3, 4])!;
  assert.equal(young.rate, 'bot 7 d');
  assert.ok(Math.abs(young.share - (0.98 - (0.01 / 4) * 167)) < 1e-9, `${young.share}`);
  assert.ok(young.share > 0.5, 'was projected at 0% before the fix');
});

test('the allowance that expires soonest is used first: leftover per hour to the reset', () => {
  // Pro A: 85% left, resets in 21 h. Pro B: 100% left, resets in 5 days. Both idle (steady readings).
  reading(1, { used: 0.15, day: 7 - 21 / 24 });
  reading(2, { used: 0, day: 2 });
  assert.equal(pick(ENV3), 1, 'B has more left, but A loses its 85% tomorrow');
  assert.match(accounts.explainPick(new Set(), NOW, ENV3)!.why, /pp\/h to use it/);
});

test('just after a deploy (under 6 h of readings kept) the bot rate comes from the readings now', () => {
  const env = { CLAUDE_CODE_OAUTH_TOKEN: 'a', CLAUDE_CODE_OAUTH_TOKEN_2: 'b', CLAUDE_CODE_OAUTH_TOKEN_3: 'c' };
  plans({ 1: 'Max', 3: 'Max' });
  reading(1, { used: 0.5, day: 5 }, 0.1, false); // a Max week half used in 120 h
  reading(2, { used: 0.12, day: 2 }, 0.1, false); // a Pro week 12% used in 48 h
  reading(3, { used: 0.02, day: 1 / 24 }, 0.1, false); // a Max week begun 1 h ago: left out
  const rate = accounts.groupWeeklyRate(NOW, undefined, env);
  assert.ok(Math.abs(rate - (2.5 / 120 + 0.12 / 48)) < 1e-9, `${rate}`);
  const one = accounts.projectedLeftover(1, NOW, [1, 2, 3], undefined, env)!;
  assert.equal(one.rate, 'own week');
  assert.ok(Math.abs(one.share - (0.5 - (0.5 / 120) * 48)) < 1e-9);
  const three = accounts.projectedLeftover(3, NOW, [1, 2, 3], undefined, env)!;
  assert.equal(three.rate, 'bot 7 d');
  assert.ok(Math.abs(three.share - Math.max(0, 0.98 - (rate / 11) * 167)) < 1e-9);
});

test('an asleep account is only woken when no awake account has room', () => {
  const env = { CLAUDE_CODE_OAUTH_TOKEN: 'a', CLAUDE_CODE_OAUTH_TOKEN_2: 'b' };
  reading(1, { used: 0.3, day: 3 }, 0.5);
  // Account 2 never ran: no reading, its week has not started. It must not count as "on pace".
  assert.equal(pick(env), 1, 'short answer stays on the awake account');
  assert.equal(pick(env, { kind: 'job' }), 1, 'a job too: an untouched account is not picked for its "room"');
  reading(1, { used: 0.3, day: 3 }, 0.89);
  const woke = accounts.explainPick(new Set(), NOW, env)!;
  assert.equal(woke.account.index, 2, 'account 1 is out of 5-hour room: wake 2');
  assert.match(woke.why, /^woke .*no 5h room on awake/);
  // A week that ended with no request since counts as asleep too.
  limits.recordRateLimit({ unifiedWindows: { seven_day: { utilization: 0.6, resetsAt: Math.floor(NOW / 1000) - 3600 } } }, new Date(NOW - 2 * 3600_000), 2);
  assert.equal(accounts.isAwake(2, NOW), false);
  reading(1, { used: 0.3, day: 3 }, 0.5);
  assert.equal(pick(env), 1);
});

test('which account to wake: a Pro when the awake ones only lack 5-hour room, a Max when weekly room runs out', () => {
  plans({ 1: 'Pro', 2: 'Max', 3: 'Pro', 4: 'Max' });
  reading(1, { used: 0.3, day: 3 }, 0.95);
  assert.equal(pick(ENV4), 3, '5-hour room only: the asleep Pro');
  reading(1, { used: 0.93, day: 3 }, 0.2);
  const pickMax = accounts.explainPick(new Set(), NOW, ENV4)!;
  assert.equal(pickMax.account.index, 2, 'weekly room gone: the asleep Max');
  assert.match(pickMax.why, /^woke Max \(account 2\): awake ones out of weekly room/);
  fs.rmSync(path.join(dataDir, 'plan-limits.json'), { force: true });
  limits.resetPlanLimitsCache();
  assert.equal(pick(ENV4), 2, 'nothing awake at all: a Max');
  assert.match(accounts.explainPick(new Set(), NOW, ENV4)!.why, /no account awake/);
});

test('big runs never wake an account while an awake one has room; parallel ones spread over the awake', () => {
  plans({ 1: 'Pro', 2: 'Max', 3: 'Pro' });
  reading(1, { used: 0.4, day: 3 }, 0.2);
  reading(3, { used: 0.5, day: 3 }, 0.2);
  // Account 2 (Max, untouched) has the most 5-hour room, which used to win big runs.
  const a = accounts.startOnAccount(new Set(), { kind: 'job', model: 'claude-opus-5-5' }, 'test', NOW, ENV3)!;
  const b = accounts.startOnAccount(new Set(), { kind: 'job' }, 'test', NOW, ENV3)!;
  const c = accounts.startOnAccount(new Set(), { kind: 'task' }, 'test', NOW, ENV3)!;
  assert.deepEqual([a, b, c].map((s) => s.account.index), [1, 3, 1], 'most leftover first, then the other awake one, then back');
  assert.match(a.why, /^big run: awake, leftover ~60%/);
  assert.match(b.why, /^big run: awake/);
  assert.match(c.why, /1 other big run\(s\) here/);
  assert.equal(accounts.runsOn(2), 0, 'the asleep Max stays asleep');
  for (const s of [a, b, c]) s.release();
  // Same leftover: Max first.
  reading(2, { used: 0.88, day: 3 }, 0.2); // Max, 12% left = 0.6 Pro weeks
  reading(1, { used: 0.4, day: 3 }, 0.2); // Pro, 60% left = 0.6
  reading(3, { used: 0.95, day: 3 }, 0.2);
  assert.equal(pick(ENV3, { kind: 'job' }), 2);
});

test('no "ahead" skip: an awake account ahead of its projection is still used; the band is off by default', () => {
  assert.equal(DEFAULT_BAND, 0, 'SECRETARY_ACCOUNT_WEEKLY_BAND defaults to 0 (off)');
  plans({ 1: 'Max', 2: 'Pro' });
  reading(1, { used: 0.8, day: 1.5 }); // +59 pp ahead, 20% of a Max week left = 1 Pro week
  reading(2, { used: 0.5, day: 3 }); // 50% of a Pro week left
  const p = accounts.explainPick(new Set(), NOW, { CLAUDE_CODE_OAUTH_TOKEN: 'a', CLAUDE_CODE_OAUTH_TOKEN_2: 'b' })!;
  assert.equal(p.account.index, 1, 'ahead, but it would leave the most unused');
  assert.doesNotMatch(p.why, /ahead|band/);
  // Switched back on, the band works among awake accounts only.
  (config as { SECRETARY_ACCOUNT_WEEKLY_BAND: number }).SECRETARY_ACCOUNT_WEEKLY_BAND = 20;
  const banded = accounts.explainPick(new Set(), NOW, { CLAUDE_CODE_OAUTH_TOKEN: 'a', CLAUDE_CODE_OAUTH_TOKEN_2: 'b' })!;
  assert.equal(banded.account.index, 2, 'band on: the account 59 pp ahead waits');
  assert.match(banded.why, /band 20 pp on: skipped 1 awake account/);
  reading(2, { used: 0.1, day: 5 }); // -61 pp
  assert.match(accounts.explainPick(new Set(), NOW, { CLAUDE_CODE_OAUTH_TOKEN: 'a', CLAUDE_CODE_OAUTH_TOKEN_2: 'b' })!.why, /behind/);
});

test('warm-up: one tiny request to each account whose weekly or 5-hour window has reset', async () => {
  const list = [1, 2, 3, 4].map((index) => ({ index, token: `t${index}` }));
  reading(1, { used: 0.4, day: 3 }); // both windows running
  limits.recordRateLimit({ unifiedWindows: { seven_day: { utilization: 0.4, resetsAt: Math.floor(NOW / 1000) + DAY }, five_hour: { utilization: 0.5, resetsAt: Math.floor(NOW / 1000) - 60 } } }, new Date(NOW - 5 * 3600_000), 3);
  limits.recordRateLimit({ unifiedWindows: { five_hour: { utilization: 1, status: 'rejected', resetsAt: Math.floor(NOW / 1000) + 3600 } } }, new Date(NOW), 4);
  const probed: number[] = [];
  const probe = async (i: number) => {
    probed.push(i);
    if (i !== 2) reading(i, { used: 0.01, day: 0 }); // the request starts both windows
  };
  const done = await refresh.warmUpAccounts({ accounts: list, probe, now: NOW });
  assert.deepEqual(probed, [2, 3], '1 is running, 4 is at its limit');
  assert.match(done[3], /warmed \(five_hour\)$/);
  assert.match(done[2], /still no reading/);
  probed.length = 0;
  await refresh.warmUpAccounts({ accounts: list, probe, now: NOW + 5 * 60_000 });
  assert.deepEqual(probed, [], 'a warm-up that brought no reading back is not repeated within 3 h');
  await refresh.warmUpAccounts({ accounts: list, probe, now: NOW + 181 * 60_000 });
  assert.ok(probed.includes(2), 'tried again after 3 h');
});

test('concurrent runs spread: each running big run holds its share, so parallel agents land on different accounts', () => {
  for (const n of [1, 2, 3, 4]) reading(n, { used: 0.4, day: 3 }, 0.2);
  plans({ 1: 'Max', 2: 'Max', 3: 'Pro', 4: 'Pro' });
  const started = [1, 2, 3, 4].map(() => accounts.startOnAccount(new Set(), { kind: 'job', model: 'claude-fable-5-2' }, 'test', NOW, ENV4)!);
  assert.deepEqual(started.map((s) => s.account.index).sort(), [1, 2, 3, 4], 'four parallel jobs, four accounts');
  assert.deepEqual(started.slice(0, 2).map((s) => s.account.index).sort(), [1, 2], 'Max accounts first');
  assert.equal(accounts.runsOn(3, true), 1);
  assert.ok(Math.abs(accounts.heldShare(3) - 0.15) < 1e-9, 'a Pro account holds 15% for a job');
  assert.ok(Math.abs(accounts.heldShare(1) - 0.03) < 1e-9, 'a Max account holds the same usage as 3%');
  started[2].release();
  assert.equal(accounts.runsOn(3, true), 0, 'released on finish');
  assert.equal(pick(ENV4, { kind: 'job' }), 3, 'the freed account takes the next job');
  for (const s of started) s.release();

  // Two accounts with most left over: parallel jobs still go to different ones.
  plans({ 1: 'Pro', 2: 'Pro', 3: 'Pro', 4: 'Pro' });
  reading(3, { used: 0.1, day: 5 }, 0.2); // 90% left
  reading(4, { used: 0.15, day: 5 }, 0.2); // 85% left
  const a = accounts.startOnAccount(new Set(), { kind: 'job' }, 'test', NOW, ENV4)!;
  const b = accounts.startOnAccount(new Set(), { kind: 'job' }, 'test', NOW, ENV4)!;
  assert.deepEqual([a.account.index, b.account.index], [3, 4], 'most left over first, then the next');
  assert.equal(pick(ENV4), 3, 'a short answer takes the most left over');
  a.release();
  b.release();
});

test('a held share counts against the 90% fill line, so a near-full account is skipped while runs are on it', () => {
  reading(1, { used: 0.4, day: 3 }, 0.75);
  reading(2, { used: 0.4, day: 2.9 }, 0.1);
  assert.equal(pick({ CLAUDE_CODE_OAUTH_TOKEN: 'a', CLAUDE_CODE_OAUTH_TOKEN_2: 'b' }), 1, 'short answer: soonest reset (1)');
  const job = accounts.holdAccount(1, { kind: 'job' });
  assert.equal(pick({ CLAUDE_CODE_OAUTH_TOKEN: 'a', CLAUDE_CODE_OAUTH_TOKEN_2: 'b' }), 2, '75% + a held 15% + 2%: past 90%');
  job();
  assert.equal(pick({ CLAUDE_CODE_OAUTH_TOKEN: 'a', CLAUDE_CODE_OAUTH_TOKEN_2: 'b' }), 1);
});

test('the job gate looks at the emptiest awake account with room for a job', () => {
  const env = { CLAUDE_CODE_OAUTH_TOKEN: 'a', CLAUDE_CODE_OAUTH_TOKEN_2: 'b' };
  reading(1, { used: 0.4, day: 3 }, 0.8);
  reading(2, { used: 0.4, day: 3 }, 0.2);
  const used = accounts.jobAccountUse(NOW, env)!;
  assert.ok(Math.abs(used - 0.2) < 1e-9, 'account 2 (20%), not the busy one');
  const release = accounts.holdAccount(2, { kind: 'job' });
  assert.ok(Math.abs(accounts.jobAccountUse(NOW, env)! - 0.35) < 1e-9, 'running jobs count');
  release();
});

test('usage endpoint body becomes a reading; a refused token falls back to a probe, at most every 3 h', async () => {
  const info = refresh.usageBodyToInfo({ five_hour: { utilization: 41, resets_at: '2026-12-04T05:00:00Z' }, seven_day: { utilization: 100, resets_at: '2026-12-06T04:00:00Z' } });
  assert.deepEqual(info, {
    unifiedWindows: {
      five_hour: { utilization: 0.41, resetsAt: Date.parse('2026-12-04T05:00:00Z') / 1000, status: 'allowed' },
      seven_day: { utilization: 1, resetsAt: Date.parse('2026-12-06T04:00:00Z') / 1000, status: 'rejected' },
    },
  });
  assert.equal(refresh.usageBodyToInfo({ error: 'x' }), undefined);

  const list = [
    { index: 1, token: 'ok-token' },
    { index: 2, token: 'setup-token' },
  ];
  const seenAuth: string[] = [];
  const fetchImpl = async (_url: string, init: { headers: Record<string, string> }) => {
    seenAuth.push(init.headers.Authorization);
    if (init.headers.Authorization === 'Bearer setup-token') return { status: 403, json: async () => ({}) };
    return { status: 200, json: async () => ({ five_hour: { utilization: 12, resets_at: new Date(NOW + 3600_000).toISOString() }, seven_day: { utilization: 33, resets_at: new Date(NOW + 3 * DAY * 1000).toISOString() } }) };
  };
  // Account 2 was last read four hours ago, inside a running week.
  limits.recordRateLimit({ unifiedWindows: { seven_day: { utilization: 0.2, resetsAt: NOW / 1000 + 2 * DAY } } }, new Date(NOW - 4 * 3600_000), 2);
  const probed: number[] = [];
  const done = await refresh.refreshStaleReadings(30, { fetchImpl, accounts: list, probe: async (i) => void probed.push(i), now: NOW });
  assert.deepEqual(done, { 1: 'endpoint', 2: 'probe' });
  assert.deepEqual(probed, [2]);
  assert.equal(limits.openWindow(1, 'seven_day', NOW).used, 0.33);
  // 40 minutes later: account 1 is stale again and read again; 2 is not probed again within 3 h,
  // and the refused endpoint is not asked again for a day.
  seenAuth.length = 0;
  const later = await refresh.refreshStaleReadings(30, { fetchImpl, accounts: list, probe: async (i) => void probed.push(i), now: NOW + 40 * 60_000 });
  assert.deepEqual(later, { 1: 'endpoint' });
  assert.deepEqual(seenAuth, ['Bearer ok-token']);
  assert.deepEqual(probed, [2]);

  // An account whose week is over is not probed: a request would start its next week early.
  refresh.resetRefreshState();
  fs.rmSync(path.join(dataDir, 'plan-limits.json'), { force: true });
  limits.resetPlanLimitsCache();
  const idle = await refresh.refreshStaleReadings(30, { fetchImpl, accounts: [{ index: 2, token: 'setup-token' }], probe: async (i) => void probed.push(i), now: NOW });
  assert.deepEqual(idle, { 2: 'skipped (week not running)' });
  assert.deepEqual(probed, [2], 'no new probe');
});

// ── A run that runs out partway moves to another account ─────────────

type FakeOptions = {
  env?: Record<string, string | undefined>;
  hooks?: { PreToolUse?: Array<{ hooks: Array<(input: unknown, id: string, extra: unknown) => Promise<unknown>> }> };
};

test('out of usage after using tools: the run carries on on another account, told what was done', async () => {
  (config as { SECRETARY_MODEL_ROUTER: boolean }).SECRETARY_MODEL_ROUTER = false;
  const calls: { token?: string; prompt: string }[] = [];
  const original = sdkRuntime.query;
  sdkRuntime.query = ((args: { prompt: AsyncIterable<{ message: { content: unknown } }>; options: FakeOptions }) =>
    (async function* () {
      let prompt = '';
      for await (const first of args.prompt) {
        const content = first.message.content;
        prompt = typeof content === 'string' ? content : JSON.stringify(content);
        break;
      }
      calls.push({ token: args.options.env?.CLAUDE_CODE_OAUTH_TOKEN, prompt });
      if (calls.length === 1) {
        // Works a bit (a tool call the guard allows), then the account runs out.
        const guard = args.options.hooks!.PreToolUse![0].hooks[0];
        await guard({ hook_event_name: 'PreToolUse', tool_name: 'Grep', tool_input: { pattern: 'needle' }, tool_use_id: 't1' }, 't1', { signal: new AbortController().signal });
        yield { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Grep', input: { pattern: 'needle' } }], usage: { input_tokens: 10 } } };
        yield { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', utilization: 1, resetsAt: Math.floor(Date.now() / 1000) + 3600 } };
        yield { type: 'result', subtype: 'success', is_error: true, result: "You've hit your 5-hour limit", num_turns: 1 };
        return;
      }
      yield { type: 'result', subtype: 'success', is_error: false, result: 'finished on the other account', num_turns: 1, total_cost_usd: 0.01 };
    })()) as never;
  const trace = new RunTrace();
  try {
    const result = await askSecretary({
      group: { chatId: -1009200, title: 'T', enabled: true, enabledAt: '2026-12-01T00:00:00Z', enabledBy: 1 },
      question: 'find the needle and tell me',
      asker: 'Alice',
      askerId: 1,
      botName: 'Sekre',
      trace,
    } as never);
    assert.equal(result.text, 'finished on the other account');
    assert.deepEqual(calls.map((c) => c.token), ['tok-one', 'tok-two'], 'moved from account 1 to account 2');
    assert.match(calls[1].prompt, /ran out of usage partway/);
    assert.match(calls[1].prompt, /called Grep \{"pattern":"needle"\}/, 'the hand-over lists what was done');
    assert.equal(trace.account, 2);
    assert.equal(trace.accountSwitches, 1);
    assert.equal(accounts.runsOn(1) + accounts.runsOn(2), 0, 'holds released');
  } finally {
    sdkRuntime.query = original;
  }
});

test('the hand-over note warns against repeating side effects', () => {
  const note = accounts.accountHandoverNote(4, [{ tool: 'telegram', input: '{"method":"sendMessage"}' }, { said: 'posting now' }]);
  assert.match(note, /account 4 ran out of usage/);
  assert.match(note, /- called telegram \{"method":"sendMessage"\}/);
  assert.match(note, /- said: posting now/);
  assert.match(note, /Do not repeat anything that sends/);
});
