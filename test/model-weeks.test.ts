import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-weeks-test-'));
process.env.CLAUDEGRAM_ENV_PATH = path.join(dataDir, 'no-such.env');
process.env.TELEGRAM_BOT_TOKEN = 'test-token';
process.env.DATA_DIR = dataDir;
process.env.SECRETARY_TIMEZONE = 'Asia/Singapore';

const limits = await import('../src/secretary/plan-limits.js');
const accounts = await import('../src/secretary/accounts.js');
const { usageBodyToInfo, readUsageEndpoint } = await import('../src/secretary/usage-refresh.js');

after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
beforeEach(() => {
  for (const f of ['plan-limits.json', 'model-limits.json', 'plan-limits-history.json', 'model-parks.json']) fs.rmSync(path.join(dataDir, f), { force: true });
  limits.resetPlanLimitsCache();
  accounts.clearModelParks();
  accounts.clearHolds();
});

const NOW = Date.parse('2026-12-04T11:00:00Z'); // Fri 19:00 in Singapore
const inHours = (h: number) => Math.floor(NOW / 1000) + h * 3600;
const iso = (h: number) => new Date(NOW + h * 3600_000).toISOString();
const ENV = { CLAUDE_CODE_OAUTH_TOKEN: 'tok-one', CLAUDE_CODE_OAUTH_TOKEN_2: 'tok-two', PATH: '/usr/bin' };
const FABLE = { kind: 'job' as const, model: 'claude-fable-5-5' };

function week(account: number, utilization: number, hours = 72, five = 0.1) {
  limits.recordRateLimit(
    {
      unifiedWindows: {
        five_hour: { utilization: five, resetsAt: inHours(3), status: 'allowed' },
        seven_day: { utilization, resetsAt: inHours(hours), status: 'allowed' },
      },
    },
    new Date(NOW),
    account,
  );
}

// The usage endpoint's body, as the shipped CLI's types describe it (limits[] rows).
const BODY = {
  five_hour: { utilization: 12, resets_at: iso(3) },
  seven_day: { utilization: 30, resets_at: iso(72) },
  seven_day_opus: null,
  limits: [
    { kind: 'session', group: 'session', percent: 12, resets_at: iso(3), severity: 'normal', is_active: false },
    { kind: 'weekly_all', group: 'weekly', percent: 30, resets_at: iso(72), severity: 'normal', is_active: false },
    { kind: 'weekly_scoped', group: 'weekly', percent: 62, resets_at: iso(90), scope: { model: { display_name: 'Fable' } }, severity: 'warning', is_active: true },
    { kind: 'weekly_scoped', group: 'weekly', percent: 5, resets_at: iso(90), scope: { surface: { display_name: 'Claude Design' } }, severity: 'normal', is_active: false },
  ],
};

test('usage endpoint: weekly_scoped rows with a model become model weeks (surfaces and other kinds are not)', () => {
  const info = usageBodyToInfo(BODY)!;
  assert.deepEqual(info.modelWeeks, [{ name: 'Fable', utilization: 0.62, resetsAt: inHours(90), status: 'allowed' }]);
  assert.ok(info.unifiedWindows, 'the 5-hour and weekly windows are still read');
  // An older body: top-level seven_day_opus only.
  const old = usageBodyToInfo({ seven_day_opus: { utilization: 100, resets_at: iso(10) } })!;
  assert.deepEqual(old.modelWeeks, [{ name: 'Opus', utilization: 1, resetsAt: inHours(10), status: 'rejected' }]);
  assert.equal(usageBodyToInfo({ limits: [] }), undefined, 'nothing to keep');
});

test('usage endpoint read end to end: the Fable week is kept per account and mirrored for the workspace', async () => {
  const group = path.join(dataDir, 'groups', 'group_333');
  fs.mkdirSync(group, { recursive: true });
  const fetchImpl = async () => ({ status: 200, json: async () => BODY });
  assert.deepEqual(await readUsageEndpoint({ index: 2, token: 'tok' }, fetchImpl, () => new Date(NOW)), { ok: true });
  const w = limits.modelWeeks(2).fable;
  assert.equal(w.utilization, 0.62);
  assert.equal(w.source, 'endpoint');
  const copy = JSON.parse(fs.readFileSync(path.join(group, 'model-limits.json'), 'utf8'));
  assert.equal(copy['2'].fable.utilization, 0.62);
  assert.deepEqual(limits.modelWeeks(1), {}, 'other accounts untouched');
});

test('in-run event: unifiedWindows.seven_day_overage_included is the Fable week; a rejecting one-window event marks it reached', () => {
  limits.recordRateLimit(
    {
      status: 'allowed',
      unifiedWindows: {
        five_hour: { utilization: 0.2, resetsAt: inHours(3) },
        seven_day: { utilization: 0.4, resetsAt: inHours(72) },
        seven_day_overage_included: { utilization: 0.81, resetsAt: inHours(50), status: 'allowed_warning' },
      },
    },
    new Date(NOW),
    3,
  );
  assert.equal(limits.modelWeeks(3).fable.utilization, 0.81);
  assert.equal(limits.modelWeeks(3).fable.source, 'event');
  assert.equal(limits.limitedUntil(3, NOW), undefined, 'a model week never limits the whole account');

  limits.recordRateLimit({ status: 'rejected', rateLimitType: 'seven_day_overage_included', utilization: 1, resetsAt: inHours(50) }, new Date(NOW), 3);
  const view = limits.modelWeekView(3, 'claude-fable-5-5', NOW)!;
  assert.equal(view.rejected, true);
  assert.equal(view.estimated, false);
  assert.equal(limits.limitedUntil(3, NOW), undefined);
  limits.recordRateLimit({ status: 'rejected', rateLimitType: 'seven_day_opus', utilization: 1, resetsAt: inHours(20) }, new Date(NOW), 3);
  assert.equal(limits.modelWeekView(3, 'opus', NOW)?.rejected, true, 'seven_day_opus → the Opus week');
  assert.equal(limits.modelWeekView(3, 'claude-haiku-5-5', NOW), undefined, 'Haiku has no week of its own');
});

test('no Fable reading: estimate from the owner\'s rule (Fable week = ½ of the weekly), marked est.', () => {
  week(1, 0.2);
  const view = limits.modelWeekView(1, 'fable', NOW)!;
  assert.equal(view.estimated, true);
  assert.equal(Math.round(view.used * 100), 40, '2 × the weekly %');
  assert.equal(limits.modelWeekView(2, 'fable', NOW), undefined, 'no weekly reading either: nothing to estimate from');
  const room = accounts.modelRoom(1, 'fable', NOW)!;
  assert.equal(room.full, false);
  assert.ok(Math.abs(room.units - 0.6 * 0.5) < 1e-9, 'room = (1 − 40%) × ½ week');
  week(1, 0.5);
  assert.equal(accounts.modelRoom(1, 'fable', NOW)!.full, true, 'an estimate counts as full only at 100%');
});

test('picker: a Fable run skips an account whose Fable week is full; other models still use it', () => {
  week(1, 0.1, 30);
  week(2, 0.1, 30);
  // Account 1's Fable week resets sooner, so it would be used first...
  limits.recordRateLimit({ unifiedWindows: { seven_day_overage_included: { utilization: 0.3, resetsAt: inHours(20) } } }, new Date(NOW), 1);
  limits.recordRateLimit({ unifiedWindows: { seven_day_overage_included: { utilization: 0.3, resetsAt: inHours(60) } } }, new Date(NOW), 2);
  assert.equal(accounts.explainPick(new Set(), NOW, ENV, FABLE)?.account.index, 1);
  // ...until it is at 90%: then the Fable run goes to 2.
  limits.recordRateLimit({ unifiedWindows: { seven_day_overage_included: { utilization: 0.92, resetsAt: inHours(20) } } }, new Date(NOW), 1);
  const pick = accounts.explainPick(new Set(), NOW, ENV, FABLE)!;
  assert.equal(pick.account.index, 2);
  assert.match(pick.why, /Fable week 30%/);
  // A rejected Fable week takes the account out for Fable entirely (even when 2 is skipped).
  limits.recordRateLimit({ status: 'rejected', rateLimitType: 'seven_day_overage_included', utilization: 1, resetsAt: inHours(20) }, new Date(NOW), 1);
  assert.equal(accounts.explainPick(new Set([2]), NOW, ENV, FABLE), undefined);
  // Opus still runs on account 1.
  assert.equal(accounts.explainPick(new Set([2]), NOW, ENV, { kind: 'job', model: 'claude-opus-5-5' })?.account.index, 1);
});

test('picker: the Fable week ranks a Fable run when it binds (less room than the weekly leftover)', () => {
  // Same weeks; account 2's Fable week has more room left, account 1's weekly would leave more.
  week(1, 0.1, 30);
  week(2, 0.3, 30);
  limits.recordRateLimit({ unifiedWindows: { seven_day_overage_included: { utilization: 0.85, resetsAt: inHours(30) } } }, new Date(NOW), 1);
  limits.recordRateLimit({ unifiedWindows: { seven_day_overage_included: { utilization: 0.2, resetsAt: inHours(30) } } }, new Date(NOW), 2);
  assert.equal(accounts.explainPick(new Set(), NOW, ENV, { kind: 'job', model: 'claude-opus-5-5' })?.account.index, 1, 'Opus: by the weekly leftover');
  const pick = accounts.explainPick(new Set(), NOW, ENV, FABLE)!;
  assert.equal(pick.account.index, 2, 'Fable: by the Fable week, which binds');
  assert.match(pick.why, /Fable week 20% \(binding\)/);
  const left = accounts.rankLeftover({ share: 0.9, units: 0.9, rate: 'none', resetsAt: NOW + 30 * 3600_000, perHour: 0.03 }, accounts.modelRoom(1, 'fable', NOW), NOW);
  assert.equal(left.byModel, true);
  assert.ok(Math.abs(left.units - 0.15 * 0.5) < 1e-9);
});

test('PR #46 parking stays as the backstop when no reading shows the model limit', () => {
  week(1, 0.1);
  week(2, 0.1);
  accounts.parkAccountForModel(1, 'claude-fable-5-5', NOW + 3600_000, NOW);
  assert.equal(accounts.explainPick(new Set(), NOW, ENV, FABLE)?.account.index, 2);
});

test('/usage lists each account\'s model weeks: real ones with their reset, estimates marked est.', () => {
  week(1, 0.2);
  week(2, 0.1);
  limits.recordRateLimit({ unifiedWindows: { seven_day_overage_included: { utilization: 0.62, resetsAt: inHours(91) } } }, new Date(NOW), 2);
  const text = limits.describePlanLimits(new Date(NOW), 2);
  assert.match(text, /Account 1:[\s\S]*• Fable week: ~40% est\. \(no Fable reading yet; taken as 50% of the weekly allowance\)/);
  assert.match(text, /Account 2:[\s\S]*• Fable week: 62% used, resets Tue 8 Dec 14:00/);
  assert.equal(limits.modelWeekLines(1, new Date(NOW + 100 * 3600_000)).length, 0, 'after the week ends: no estimate without a running week');
  assert.match(limits.modelWeekLines(2, new Date(NOW + 100 * 3600_000)).join('\n'), /Fable week: reset .*no newer reading yet/);
});
