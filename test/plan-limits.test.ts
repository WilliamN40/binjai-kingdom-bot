import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-limits-test-'));
process.env.CLAUDEGRAM_ENV_PATH = path.join(dataDir, 'no-such.env');
process.env.TELEGRAM_BOT_TOKEN = 'test-token';
process.env.DATA_DIR = dataDir;
process.env.SECRETARY_TIMEZONE = 'Asia/Singapore';

const limits = await import('../src/secretary/plan-limits.js');
const { formatUsage } = await import('../src/secretary/usage.js');

after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
beforeEach(() => {
  fs.rmSync(path.join(dataDir, 'plan-limits.json'), { force: true });
  limits.resetPlanLimitsCache();
});

// 2026-12-01 11:25 in Singapore.
const NOW = new Date('2026-12-01T03:25:00Z');

test('both windows are read from the event the CLI sends, and shown with local reset times', () => {
  // As Claude Code 2.1.332 sent it on the production VM.
  limits.recordRateLimit(
    {
      status: 'allowed',
      resetsAt: 1796101200,
      rateLimitType: 'five_hour',
      overageStatus: 'rejected',
      isUsingOverage: false,
      unifiedWindows: {
        five_hour: { utilization: 0.22, resetsAt: 1796101200, status: 'allowed' },
        seven_day: { utilization: 0.11, resetsAt: 1796508000, status: 'allowed' },
      },
    },
    NOW,
  );
  const text = limits.describePlanLimits(NOW);
  assert.match(text, /5-hour: 22% used, resets today 13:00/);
  assert.match(text, /Weekly: 11% used, resets Sun 6 Dec 06:00/);

  limits.resetPlanLimitsCache();
  assert.match(limits.describePlanLimits(NOW), /22% used/, 'the reading survives a restart');
});

test('the documented one-window form works too, and a reached limit says so', () => {
  limits.recordRateLimit({ status: 'rejected', resetsAt: 1796101200, utilization: 1, rateLimitType: 'five_hour' }, NOW);
  assert.match(limits.describePlanLimits(NOW), /5-hour: 100% used \(limit reached\), resets today 13:00/);
  assert.doesNotMatch(limits.describePlanLimits(NOW), /Weekly/);
});

test('a window past its reset is not shown as still used, and nothing seen yet says so', () => {
  assert.match(limits.describePlanLimits(NOW), /no reading yet/);
  limits.recordRateLimit({ rateLimitType: 'five_hour', status: 'allowed', utilization: 0.9, resetsAt: 1796101200 }, NOW);
  const later = new Date('2026-12-01T06:00:00Z');
  assert.match(limits.describePlanLimits(later), /5-hour: reset today 13:00; no newer reading yet/);
  limits.recordRateLimit('garbage', NOW);
  limits.recordRateLimit({ unrelated: true }, NOW);
});

test('a background run is told the local time it will be stopped, and to wrap up before it', async () => {
  const { deadlineNote } = await import('../src/secretary/agent.js');
  const note = deadlineNote(new Date('2026-12-01T07:22:00Z'), 60 * 60_000); // 15:22 in Singapore
  assert.match(note, /You will be stopped at 16:22 \(60 minutes after you started\)/);
  assert.match(note, /5 minutes before that, start nothing new/);
  assert.match(note, /what is done and what is left/);
  assert.match(deadlineNote(new Date('2026-12-01T15:50:00Z'), 30 * 60_000), /stopped at 00:20/, 'past midnight in local time');
});

test('/usage starts with the plan limits', () => {
  // formatUsage reads the clock, so the window must still be open whenever the test runs.
  const inAnHour = Math.floor(Date.now() / 1000) + 3600;
  limits.recordRateLimit({ unifiedWindows: { five_hour: { utilization: 0.5, resetsAt: inAnHour } } });
  assert.match(formatUsage(-1007770001, 7), /^Claude plan limits \(whole bot account[\s\S]*5-hour: 50% used[\s\S]*No Claude usage in this group/);
});

test('readings are mirrored into every group folder for workspace scripts (the /usage PNG)', () => {
  const groupA = path.join(dataDir, 'groups', 'group_111');
  const groupB = path.join(dataDir, 'groups', 'group_222');
  fs.mkdirSync(groupA, { recursive: true });
  fs.mkdirSync(groupB, { recursive: true });
  limits.recordRateLimit(
    { unifiedWindows: { five_hour: { utilization: 0.5, resetsAt: 1796101200, status: 'allowed' } } },
    NOW,
    2,
  );
  for (const dir of [groupA, groupB]) {
    const copy = JSON.parse(fs.readFileSync(path.join(dir, 'plan-limits.json'), 'utf8'));
    assert.equal(copy['2'].five_hour.utilization, 0.5);
  }
});
