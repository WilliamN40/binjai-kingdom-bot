import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'accounts-test-'));
process.env.CLAUDEGRAM_ENV_PATH = path.join(dataDir, 'no-such.env');
process.env.TELEGRAM_BOT_TOKEN = 'test-token';
process.env.DATA_DIR = dataDir;
process.env.SECRETARY_TIMEZONE = 'Asia/Singapore';

const accounts = await import('../src/secretary/accounts.js');
const limits = await import('../src/secretary/plan-limits.js');
const { collectAnswers } = await import('../src/secretary/agent.js');
const { RunInbox, userMessage } = await import('../src/secretary/steering.js');

after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
beforeEach(() => {
  fs.rmSync(path.join(dataDir, 'plan-limits.json'), { force: true });
  limits.resetPlanLimitsCache();
});

const NOW = Date.parse('2026-12-01T14:00:00Z'); // 22:00 in Singapore
const inHours = (h: number) => Math.floor(NOW / 1000) + h * 3600;
const ENV = { CLAUDE_CODE_OAUTH_TOKEN: 'tok-one', CLAUDE_CODE_OAUTH_TOKEN_2: 'tok-two', PATH: '/usr/bin' };

test('accounts come from CLAUDE_CODE_OAUTH_TOKEN and CLAUDE_CODE_OAUTH_TOKEN_2..9', () => {
  assert.deepEqual(accounts.claudeAccounts(ENV).map((a) => a.index), [1, 2]);
  assert.deepEqual(accounts.claudeAccounts({ CLAUDE_CODE_OAUTH_TOKEN_3: ' x ', CLAUDE_CODE_OAUTH_TOKEN_2: '' }), [
    { index: 1, token: undefined },
    { index: 3, token: 'x' },
  ], 'an empty one is skipped; account 1 may be the machine login');
});

test('fill-first: account 1 until it is 90% full, then the next; back to 1 once it resets', () => {
  const five = (account: number, utilization: number, status = 'allowed', hours = 1) =>
    limits.recordRateLimit({ unifiedWindows: { five_hour: { utilization, resetsAt: inHours(hours), status } } }, new Date(NOW), account);
  assert.equal(accounts.pickAccount(new Set(), NOW, ENV)?.index, 1, 'nothing known: account 1 first');
  five(1, 0.87);
  assert.equal(accounts.pickAccount(new Set(), NOW, ENV)?.index, 1, '87%: still account 1 (2 stays fresh)');
  five(1, 0.91);
  assert.equal(accounts.pickAccount(new Set(), NOW, ENV)?.index, 2, 'past 90%: on to account 2');
  limits.recordRateLimit({ unifiedWindows: { seven_day: { utilization: 0.93, resetsAt: inHours(100), status: 'allowed' } } }, new Date(NOW), 2);
  assert.equal(accounts.pickAccount(new Set(), NOW, ENV)?.index, 1, 'both past 90% (2 by its week): the emptier one');

  five(1, 1, 'rejected');
  assert.equal(accounts.pickAccount(new Set(), NOW, ENV)?.index, 2, 'at its limit: skipped');
  assert.equal(accounts.pickAccount(new Set([2]), NOW, ENV), undefined, 'none left once 2 was tried');
  assert.equal(accounts.pickAccount(new Set(), NOW + 2 * 3600_000, ENV)?.index, 1, 'back to 1 after its reset');
});

test('a Claude token can be set from chat: it replaces the .env one, starts fresh, and can be put back', () => {
  fs.rmSync(path.join(dataDir, 'claude-accounts.json'), { force: true });
  const good = `sk-ant-oat01-${'A'.repeat(90)}`;
  assert.equal(accounts.claudeTokenSlot('CLAUDE_TOKEN_2'), 2);
  assert.equal(accounts.claudeTokenSlot('claude_token_3'), 3);
  assert.equal(accounts.claudeTokenSlot('CLAUDE_TOKEN_0'), undefined);
  assert.equal(accounts.claudeTokenSlot('CLAUDE_TOKEN_10'), 10);
  assert.equal(accounts.claudeTokenSlot('CLAUDE_TOKEN_99'), 99);
  assert.equal(accounts.claudeTokenSlot('CLAUDE_TOKEN_100'), undefined);
  assert.equal(accounts.claudeTokenSlot('CLAUDE_TOKEN_01'), undefined);
  assert.equal(accounts.claudePlanSlot('CLAUDE_PLAN_10'), 10);
  assert.equal(accounts.claudeTokenSlot('OPENAI_KEY'), undefined);
  assert.throws(() => accounts.setAccountToken(2, 'sk-proj-abc', 'W'), /does not look like a Claude token/);

  limits.recordRateLimit({ unifiedWindows: { five_hour: { utilization: 0.99, resetsAt: inHours(1) } } }, new Date(NOW), 2);
  const before = accounts.setAccountToken(2, ` ${good} `, 'William N (@WilliamN40)', new Date(NOW));
  assert.equal(before, undefined);
  assert.equal(accounts.claudeAccounts(ENV).find((a) => a.index === 2)?.token, good, 'replaces the .env token');
  assert.equal(limits.accountLoad(2, NOW), 0, 'a new account: the old readings are gone');
  assert.equal(accounts.accountTokenInfo()[2]?.setBy, 'William N (@WilliamN40)');
  assert.ok(!JSON.stringify(accounts.accountTokenInfo()).includes('sk-ant'), 'listings never carry the token');
  assert.equal((fs.statSync(path.join(dataDir, 'claude-accounts.json')).mode & 0o777).toString(8), process.platform === 'win32' ? (fs.statSync(path.join(dataDir, 'claude-accounts.json')).mode & 0o777).toString(8) : '600');

  const third = `sk-ant-oat01-${'B'.repeat(90)}`;
  const previous = accounts.setAccountToken(2, third, 'sean', new Date(NOW));
  assert.equal(accounts.restoreAccountToken(2, previous, 'sk-ant-oat01-somethingelse'), false, 'a newer token is left alone');
  assert.equal(accounts.restoreAccountToken(2, previous, third), true);
  assert.equal(accounts.claudeAccounts(ENV).find((a) => a.index === 2)?.token, good, 'a token that failed its check is rolled back');

  accounts.setAccountToken(3, third, 'sean', new Date(NOW));
  assert.deepEqual(accounts.claudeAccounts(ENV).map((a) => a.index), [1, 2, 3], 'a new account can be added from chat');
  assert.equal(accounts.unsetAccountToken(2), true);
  assert.equal(accounts.claudeAccounts(ENV).find((a) => a.index === 2)?.token, 'tok-two', 'back on the .env token');
  assert.equal(accounts.unsetAccountToken(2), false);
  fs.rmSync(path.join(dataDir, 'claude-accounts.json'), { force: true });
});

test('when every account is at its limit, people are told when it is back', () => {
  for (const account of [1, 2]) {
    limits.recordRateLimit({ status: 'rejected', rateLimitType: 'five_hour', utilization: 1, resetsAt: inHours(account) }, new Date(NOW), account);
  }
  assert.equal(accounts.firstAccountBack(NOW, ENV), inHours(1) * 1000);
  assert.equal(accounts.pickAccount(new Set(), NOW, ENV), undefined);
});

test('a run holds only the token of the account it runs on', () => {
  const env = accounts.accountEnv({ ...ENV, HOME: '/home/x' }, { index: 2, token: 'tok-two' });
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, 'tok-two');
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN_2, undefined);
  assert.equal(env.HOME, '/home/x');
  const machine = accounts.accountEnv({ PATH: '/bin' }, { index: 1 });
  assert.equal(machine.CLAUDE_CODE_OAUTH_TOKEN, undefined, 'the machine login: nothing set');
});

test('older single-account readings are read as account 1, and /usage shows each account', () => {
  fs.writeFileSync(path.join(dataDir, 'plan-limits.json'), JSON.stringify({ five_hour: { utilization: 1, resetsAt: inHours(1), status: 'rejected', seenAt: new Date(NOW).toISOString() } }));
  limits.resetPlanLimitsCache();
  assert.equal(limits.limitedUntil(1, NOW), inHours(1) * 1000);
  limits.recordRateLimit({ unifiedWindows: { five_hour: { utilization: 0.1, resetsAt: inHours(4) } } }, new Date(NOW), 2);
  const text = limits.describePlanLimits(new Date(NOW), 2);
  assert.match(text, /^Claude plan limits \(2 accounts/);
  assert.match(text, /Account 1:\n• 5-hour: 100% used \(limit reached\), resets today 23:00/);
  assert.match(text, /Account 2:\n• 5-hour: 10% used/);
  assert.match(limits.describePlanLimits(new Date(NOW), 1), /whole bot account/, 'one account: as before');
});

const run = () => {
  const inbox = new RunInbox();
  inbox.start(userMessage('q'));
  return inbox;
};
async function* stream(items: Array<Record<string, unknown>>) {
  for (const item of items) yield item as never;
}

test('a reached limit is an error to switch accounts on, never an answer to post', async () => {
  const posted: string[] = [];
  // As the CLI sent it on 1 Dec: a "success" carrying the limit text, after a rejected reading.
  await assert.rejects(
    collectAnswers(
      stream([
        { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', utilization: 1, resetsAt: inHours(1) } },
        { type: 'result', subtype: 'success', is_error: true, result: "You've hit your 5-hour limit · resets 3pm (UTC)", num_turns: 1 },
      ]),
      run(),
      async (t) => {
        posted.push(t);
      },
      2,
    ),
    (error: Error) => error.name === 'PlanLimitError' && (error as InstanceType<typeof accounts.PlanLimitError>).account === 2,
  );
  assert.deepEqual(posted, [], 'nothing posted');
  assert.equal(limits.limitedUntil(2, NOW), inHours(1) * 1000, 'account 2 is now marked');
});

test('the limit text alone (no reading) also counts, and marks the account for a while', async () => {
  await assert.rejects(
    collectAnswers(stream([{ type: 'result', subtype: 'success', is_error: true, result: "You've hit your weekly limit", num_turns: 1 }]), run(), async () => {}, 1),
    { name: 'PlanLimitError' },
  );
  assert.ok((limits.limitedUntil(1) ?? 0) > Date.now(), 'skipped for now');
  await assert.rejects(
    collectAnswers(stream([{ type: 'result', subtype: 'success', is_error: true, result: 'API Error: 529 overloaded', num_turns: 1 }]), run(), async () => {}, 2),
    (error: Error) => error.name === 'Error' && /overloaded/.test(error.message),
    'other errors stay ordinary errors, and are not posted either',
  );
});

test('a run can be read again from the start for a retry, with what was pushed meanwhile', async () => {
  const inbox = new RunInbox();
  inbox.push('added before the first attempt');
  inbox.start(userMessage('question, attempt 1'));
  const first: string[] = [];
  for await (const m of inbox) {
    first.push(String((m as { message: { content: unknown } }).message.content));
    if (first.length === 2) break;
  }
  inbox.close();
  inbox.reopen(userMessage('question, attempt 2'));
  assert.equal(inbox.isOpen, true);
  const second: string[] = [];
  const reading = (async () => {
    for await (const m of inbox) second.push(String((m as { message: { content: unknown } }).message.content));
  })();
  await new Promise((r) => setTimeout(r, 5));
  inbox.close();
  await reading;
  assert.deepEqual(second, ['question, attempt 2', 'added before the first attempt']);
});

test('the account whose week resets soonest is used first, so no weekly allowance is wasted', () => {
  const week = (account: number, utilization: number, resetsInHours: number) =>
    limits.recordRateLimit({ unifiedWindows: { seven_day: { utilization, resetsAt: inHours(resetsInHours), status: 'allowed' } } }, new Date(NOW), account);
  // Account 1: 60% used, resets tomorrow; account 2: 20% used, resets in 6 days.
  week(1, 0.6, 24);
  week(2, 0.2, 144);
  assert.equal(accounts.pickAccount(new Set(), NOW, ENV)?.index, 1, 'use up what would be lost tomorrow first');
  week(2, 0.2, 10);
  assert.equal(accounts.pickAccount(new Set(), NOW, ENV)?.index, 2, 'now 2 resets sooner');
  week(2, 0.92, 10);
  assert.equal(accounts.pickAccount(new Set(), NOW, ENV)?.index, 1, 'but not past 90%: it never runs dry mid-week');
  limits.recordRateLimit({ unifiedWindows: { five_hour: { utilization: 0.95, resetsAt: inHours(2), status: 'allowed' } } }, new Date(NOW), 1);
  assert.equal(accounts.pickAccount(new Set(), NOW, ENV)?.index, 2, 'both past 90% somewhere: the emptiest (2 at 92% beats 1 at 95%)');
});

test('a fresh token with no readings waits as the reserve', () => {
  const env = { ...ENV, CLAUDE_CODE_OAUTH_TOKEN_3: 'tok-three' };
  limits.recordRateLimit({ unifiedWindows: { seven_day: { utilization: 0.5, resetsAt: inHours(50), status: 'allowed' } } }, new Date(NOW), 2);
  assert.equal(accounts.pickAccount(new Set(), NOW, env)?.index, 2, 'a known weekly reset comes before unknown ones');
  limits.recordRateLimit({ unifiedWindows: { seven_day: { utilization: 0.95, resetsAt: inHours(50), status: 'allowed' } } }, new Date(NOW), 2);
  assert.equal(accounts.pickAccount(new Set(), NOW, env)?.index, 1, 'of the unknown ones, the lower number; 3 stays fresh');
});

test('plan labels: /usage shows which account is Pro or Max; a new token clears the old label', () => {
  fs.rmSync(path.join(dataDir, 'claude-account-plans.json'), { force: true });
  fs.rmSync(path.join(dataDir, 'claude-accounts.json'), { force: true });
  assert.equal(accounts.claudePlanSlot('CLAUDE_PLAN_3'), 3);
  assert.equal(accounts.claudePlanSlot('claude_plan_0'), undefined);
  assert.equal(accounts.normalizePlan(' pro '), 'Pro');
  assert.equal(accounts.normalizePlan('MAX 20X'), 'Max 20x');
  assert.equal(accounts.normalizePlan('max5x'), 'Max 5x');
  assert.equal(accounts.normalizePlan('Team Premium'), 'Team Premium');
  assert.throws(() => accounts.normalizePlan(' '), /Give the plan/);
  assert.throws(() => accounts.normalizePlan('x'.repeat(30)), /short/);

  accounts.setAccountPlan(1, 'max 20x');
  accounts.setAccountPlan(3, 'pro');
  assert.deepEqual(accounts.accountPlans(), { 1: 'Max 20x', 3: 'Pro' });
  const text = limits.describePlanLimits(new Date(NOW), 3, accounts.accountPlans());
  assert.match(text, /^Account 1 \(Max 20x\):$/m);
  assert.match(text, /^Account 2:$/m);
  assert.match(text, /^Account 3 \(Pro\):$/m);
  assert.match(text, /Plan not set for account 2/);
  assert.equal(limits.accountHeading(3, accounts.accountPlans()), 'Account 3 (Pro)');

  const good = `sk-ant-oat01-${'B'.repeat(90)}`;
  accounts.setAccountToken(3, good, 'W', new Date(NOW));
  assert.equal(accounts.accountPlans()[3], undefined, 'a different token may be a different plan');
  accounts.setAccountPlan(3, 'Pro');
  accounts.setAccountToken(3, good, 'W', new Date(NOW));
  assert.equal(accounts.accountPlans()[3], 'Pro', 'the same token again keeps its label');
  accounts.setAccountPlan(3, undefined);
  assert.equal(accounts.accountPlans()[3], undefined);
  fs.rmSync(path.join(dataDir, 'claude-accounts.json'), { force: true });
  fs.rmSync(path.join(dataDir, 'claude-account-plans.json'), { force: true });
});

test('plan seed: fills unlabelled accounts once, keeps /secret labels, does not come back after clearing', () => {
  fs.rmSync(path.join(dataDir, 'claude-account-plans.json'), { force: true });
  fs.rmSync(path.join(dataDir, 'claude-account-plans.seeded'), { force: true });
  accounts.setAccountPlan(2, 'Max 20x');
  const seed = { id: 't1', plans: { 1: 'max', 2: 'Max', 3: 'pro' } };
  assert.deepEqual(accounts.seedAccountPlans(seed), [1, 3]);
  assert.deepEqual(accounts.accountPlans(), { 1: 'Max', 2: 'Max 20x', 3: 'Pro' });
  accounts.setAccountPlan(3, undefined);
  assert.deepEqual(accounts.seedAccountPlans(seed), [], 'the same seed runs once');
  assert.equal(accounts.accountPlans()[3], undefined, 'a cleared label stays cleared');
  assert.deepEqual(Object.keys(accounts.PLAN_SEED.plans).map(Number), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
});
