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

test('a run starts on the account with the most room, skipping one at its limit until it resets', () => {
  limits.recordRateLimit({ unifiedWindows: { five_hour: { utilization: 0.87, resetsAt: inHours(1), status: 'allowed' } } }, new Date(NOW), 1);
  assert.equal(accounts.pickAccount(new Set(), NOW, ENV)?.index, 2, 'nothing known about 2 yet: it has the most room');
  limits.recordRateLimit({ unifiedWindows: { five_hour: { utilization: 0.95, resetsAt: inHours(3), status: 'allowed' } } }, new Date(NOW), 2);
  assert.equal(accounts.pickAccount(new Set(), NOW, ENV)?.index, 1, 'now 1 is emptier');

  limits.recordRateLimit({ status: 'rejected', rateLimitType: 'five_hour', utilization: 1, resetsAt: inHours(1) }, new Date(NOW), 1);
  assert.equal(accounts.pickAccount(new Set(), NOW, ENV)?.index, 2, 'at its limit: skipped');
  assert.equal(accounts.pickAccount(new Set([2]), NOW, ENV), undefined, 'none left once 2 was tried');
  assert.equal(accounts.pickAccount(new Set(), NOW + 2 * 3600_000, ENV)?.index, 1, 'back after its reset');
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
  assert.equal(limits.limitedUntil(2, Date.now() - 1), inHours(1) * 1000, 'account 2 is now marked');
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
