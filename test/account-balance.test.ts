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

const NOW = Date.parse('2026-12-04T01:30:00Z'); // Fri 09:30 in Singapore
const DAY = 86_400;
const at = (hoursFromNow: number) => Math.floor(NOW / 1000) + hoursFromNow * 3600;
const ENV3 = { CLAUDE_CODE_OAUTH_TOKEN: 'a', CLAUDE_CODE_OAUTH_TOKEN_2: 'b', CLAUDE_CODE_OAUTH_TOKEN_3: 'c' };
const ENV4 = { ...ENV3, CLAUDE_CODE_OAUTH_TOKEN_4: 'd' };

/** Sets account `n`'s readings: weekly use and how many days into its week, 5-hour use. */
function reading(n: number, week: { used: number; day: number } | undefined, five = 0.1) {
  const windows: Record<string, unknown> = { five_hour: { utilization: five, resetsAt: at(3), status: 'allowed' } };
  if (week) windows.seven_day = { utilization: week.used, resetsAt: Math.floor(NOW / 1000) + Math.round((7 - week.day) * DAY), status: 'allowed' };
  limits.recordRateLimit({ unifiedWindows: windows }, new Date(NOW), n);
}

function plans(p: Record<number, string>) {
  fs.writeFileSync(path.join(dataDir, 'claude-account-plans.json'), JSON.stringify(p));
}

beforeEach(() => {
  fs.rmSync(path.join(dataDir, 'plan-limits.json'), { force: true });
  limits.resetPlanLimitsCache();
  accounts.clearHolds();
  refresh.resetRefreshState();
  plans({});
  (config as { SECRETARY_ACCOUNT_WEEKLY_BAND: number }).SECRETARY_ACCOUNT_WEEKLY_BAND = 20;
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

test('weekly band: an account more than 20 pp behind its projection goes first, the furthest behind', () => {
  reading(1, { used: 0.5, day: 3 }); // +7 pp, resets soonest of the in-band ones
  reading(2, { used: 0.3, day: 5.5 }); // -49 pp
  reading(3, { used: 0.1, day: 4 }); // -47 pp
  assert.equal(pick(ENV3), 2, 'furthest behind first, even though it is not the soonest reset');
  const why = accounts.explainPick(new Set(), NOW, ENV3)!.why;
  assert.match(why, /behind its projected weekly use/);
  reading(2, { used: 0.7, day: 5.5 }); // -9 pp
  assert.equal(pick(ENV3), 3, 'the next one behind');
  reading(3, { used: 0.5, day: 4 }); // -7 pp: everyone within 20 pp now
  assert.equal(pick(ENV3), 2, 'within the band: the week that resets soonest (owner: use the one about to reset first)');
  (config as { SECRETARY_ACCOUNT_WEEKLY_BAND: number }).SECRETARY_ACCOUNT_WEEKLY_BAND = 5;
  assert.equal(pick(ENV3), 2, 'band is configurable: at 5 pp, 2 (-9) is the furthest behind');
});

test('weekly band: an account more than 20 pp ahead is avoided while others are in the band', () => {
  reading(1, { used: 0.89, day: 4 }); // +32 pp, and its week resets soonest
  reading(2, { used: 0.5, day: 3 }); // +7 pp
  assert.equal(pick(ENV3), 2, 'ahead by 32 pp: skipped though its week resets soonest');
  assert.match(accounts.explainPick(new Set(), NOW, ENV3)!.why, /more than 20 pp ahead/);
});

test('an account whose week just reset is expected near 0%: not an outlier, not drained first', () => {
  reading(1, { used: 0.03, day: 0.1 }); // reset 2.4 h ago: +2 pp
  reading(2, { used: 0.62, day: 5 }); // -9 pp, resets in 2 days
  reading(3, { used: 0.45, day: 3 }); // +2 pp, resets in 4 days
  assert.equal(pick(ENV3), 2, 'nobody is out of the band; the soonest reset is used, not the fresh 3%');
  assert.equal(pick(ENV3, { kind: 'job' }) !== undefined, true);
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

  // Several accounts behind their projection: parallel jobs still go to different ones.
  reading(3, { used: 0.1, day: 5 }, 0.2); // -61 pp
  reading(4, { used: 0.15, day: 5 }, 0.2); // -56 pp
  const a = accounts.startOnAccount(new Set(), { kind: 'job' }, 'test', NOW, ENV4)!;
  const b = accounts.startOnAccount(new Set(), { kind: 'job' }, 'test', NOW, ENV4)!;
  assert.deepEqual([a.account.index, b.account.index], [3, 4], 'furthest behind first, then the other one behind');
  assert.equal(pick(ENV4), 3, 'a short answer still takes the furthest behind');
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

test('job → account: big runs prefer Max and the most 5-hour room; short answers keep the soonest-reset rule', () => {
  const env = { CLAUDE_CODE_OAUTH_TOKEN: 'a', CLAUDE_CODE_OAUTH_TOKEN_2: 'b' };
  plans({ 1: 'Pro', 2: 'Max 20x' });
  reading(1, { used: 0.5, day: 3.5 }, 0.3); // resets sooner
  reading(2, { used: 0.45, day: 3 }, 0.6);
  assert.equal(pick(env, { kind: 'answer', model: 'claude-haiku-5-5' }), 1, 'short Haiku answer: soonest reset');
  assert.equal(pick(env, { kind: 'job' }), 2, 'job: Max first');
  assert.equal(pick(env, { kind: 'answer', model: 'claude-opus-5-5' }), 2, 'an Opus answer counts as big');
  assert.equal(pick(env, { kind: 'task' }), 2, 'a scheduled task counts as big');
  assert.equal(accounts.planWeight(2), 20);
  assert.equal(accounts.planWeight(1), 1);
  plans({ 1: 'Pro', 2: 'Pro' });
  assert.equal(pick(env, { kind: 'job' }), 1, 'same plan: the most 5-hour room (70% free beats 40%)');
});

test('the job gate looks at the account with the most room across all accounts', () => {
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
