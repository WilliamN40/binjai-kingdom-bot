import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'self-deploy-test-'));
process.env.CLAUDEGRAM_ENV_PATH = path.join(dataDir, 'no-such.env');
process.env.TELEGRAM_BOT_TOKEN = 'test-token';
process.env.DATA_DIR = dataDir;
process.env.DEPLOY_FROM_CHAT = 'true';
process.env.BOT_REPO_URL = 'https://github.com/example/bot';
delete process.env.AUTO_DEPLOY_MAX_PER_DAY;

const deploy = await import('../src/secretary/deploy.js');
const deployDir = path.join(dataDir, 'deploy');
after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

const RUNNING = 'a'.repeat(40);
const MERGED = 'b'.repeat(40);
const CHAT = -1003799684495;

/** A fake GitHub: PR 12 merged into main as MERGED, which is on main and ahead of RUNNING. */
function fakeGitHub(over: Record<string, unknown> = {}) {
  const calls: string[] = [];
  const answers: Record<string, unknown> = {
    'pulls/12': { number: 12, title: 'Usage log: skills and tools', merged: true, merged_at: '2026-12-02T00:00:00Z', merge_commit_sha: MERGED, base: { ref: 'main' } },
    [`compare/${MERGED}...main`]: { status: 'identical' },
    [`compare/${RUNNING}...${MERGED}`]: { status: 'ahead', commits: [{}], files: [{ filename: 'src/secretary/usage.ts', status: 'modified', patch: '@@ -1 +1 @@\n-old\n+new' }, { filename: 'test/usage.test.ts', status: 'added', patch: '@@ +1 @@\n+test' }] },
    [`commits/${MERGED}/check-runs?per_page=100`]: { check_runs: [{ name: 'test', status: 'completed', conclusion: 'success' }] },
    ...over,
  };
  const gh = async <T>(endpoint: string): Promise<T> => {
    calls.push(endpoint);
    if (!(endpoint in answers)) throw new Error(`GitHub answered 404 for ${endpoint}`);
    return answers[endpoint] as T;
  };
  return { gh, calls };
}

beforeEach(() => {
  fs.rmSync(deployDir, { recursive: true, force: true });
  fs.mkdirSync(deployDir, { recursive: true });
  fs.writeFileSync(path.join(deployDir, 'current.json'), JSON.stringify({ sha: RUNNING }));
});


// Claude's review, faked: approves unless a test says otherwise.
const approve = async () => ({ approve: true, summary: 'Logs skills in the usage file.', concerns: [] as string[] });

test('auto-deploy is off by default, and the kill switch refuses before anything is looked up', async () => {
  assert.equal(deploy.autoDeploySettings().enabled, false);
  const { gh, calls } = fakeGitHub();
  const result = await deploy.requestAutoDeploy(12, 'William', { gh });
  assert.equal(result.ok, false);
  assert.match(result.reason!, /Auto-deploy is off/);
  assert.equal(calls.length, 0);
  assert.equal(fs.existsSync(path.join(deployDir, 'request.json')), false);

  deploy.setAutoDeploy(true, 'William', CHAT, 31714);
  deploy.setAutoDeploy(false, 'William', CHAT, 31714);
  assert.match((await deploy.requestAutoDeploy(12, 'William', { gh })).reason!, /off/);
});

test('a merged PR on main, newer than what runs, with green CI is requested for the report topic', async () => {
  deploy.setAutoDeploy(true, 'William N (@WilliamN40)', CHAT, 31714);
  const { gh } = fakeGitHub();
  const result = await deploy.requestAutoDeploy(12, 'William', { gh });
  assert.equal(result.ok, true, result.reason);
  const request = JSON.parse(fs.readFileSync(path.join(deployDir, 'request.json'), 'utf8'));
  assert.equal(request.sha, MERGED);
  assert.equal(request.auto, true);
  assert.equal(request.pr, 12);
  assert.equal(request.prTitle, 'Usage log: skills and tools');
  assert.equal(request.chatId, CHAT);
  assert.equal(request.threadId, 31714);
  assert.equal(request.previous, RUNNING);
  assert.equal(deploy.deployPending(), true);
  const again = await deploy.requestAutoDeploy(12, 'William', { gh });
  assert.match(again.reason!, /already queued to deploy\. Do not wait for it/, 'the same commit is not queued twice');
});

test('refuses what is not a merged PR on main, not newer, sensitive, failing CI or already failed', async () => {
  deploy.setAutoDeploy(true, 'William', CHAT, 31714);
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{ 'pulls/12': { number: 12, title: 't', merged: false, merged_at: null, merge_commit_sha: MERGED, base: { ref: 'main' } } }, /not merged/],
    [{ 'pulls/12': { number: 12, title: 't', merged: true, merged_at: 'x', merge_commit_sha: MERGED, base: { ref: 'dev' } } }, /not main/],
    [{ [`compare/${MERGED}...main`]: { status: 'diverged' } }, /not on main/],
    [{ [`compare/${MERGED}...main`]: { status: 'behind' } }, /not on main/],
    [{ [`compare/${RUNNING}...${MERGED}`]: { status: 'behind', files: [] } }, /not newer/],
    [{ [`compare/${RUNNING}...${MERGED}`]: { status: 'ahead', files: [{ filename: 'deploy/deploy.sh' }] } }, /deploy\/deploy\.sh/],
    [{ [`compare/${RUNNING}...${MERGED}`]: { status: 'ahead', files: [{ filename: 'package.json' }] } }, /package\.json/],
    [{ [`compare/${RUNNING}...${MERGED}`]: { status: 'ahead', files: [{ filename: 'Dockerfile' }] } }, /Dockerfile/],
    [{ [`commits/${MERGED}/check-runs?per_page=100`]: { check_runs: [{ name: 'test', status: 'completed', conclusion: 'failure' }] } }, /CI failed/],
    [{ [`commits/${MERGED}/check-runs?per_page=100`]: { check_runs: [{ name: 'test', status: 'in_progress', conclusion: null }] } }, /still running/],
  ];
  for (const [over, reason] of cases) {
    const { gh } = fakeGitHub(over);
    const result = await deploy.requestAutoDeploy(12, 'William', { gh });
    assert.equal(result.ok, false, `expected a refusal matching ${reason}`);
    assert.match(result.reason!, reason);
    assert.equal(fs.existsSync(path.join(deployDir, 'request.json')), false, `nothing requested for ${reason}`);
  }
  fs.writeFileSync(path.join(deployDir, 'current.json'), JSON.stringify({ sha: MERGED }));
  assert.match((await deploy.requestAutoDeploy(12, 'William', { gh: fakeGitHub().gh })).reason!, /already running/);
  fs.writeFileSync(path.join(deployDir, 'current.json'), JSON.stringify({ sha: RUNNING }));
  fs.writeFileSync(path.join(deployDir, 'bad-shas.json'), JSON.stringify([MERGED]));
  assert.match((await deploy.requestAutoDeploy(12, 'William', { gh: fakeGitHub().gh })).reason!, /already failed/);
});

test('no CI on GitHub is allowed (the host runs the tests), and is said so', async () => {
  deploy.setAutoDeploy(true, 'William', CHAT, 31714);
  const { gh } = fakeGitHub({ [`commits/${MERGED}/check-runs?per_page=100`]: { check_runs: [] } });
  const result = await deploy.checkAutoDeploy(12, { gh });
  assert.equal(result.ok, true);
  assert.match(result.checks!, /host runs the full test suite/);
});

test('at most 3 self-deploys in 24 hours', async () => {
  deploy.setAutoDeploy(true, 'William', CHAT, 31714);
  const now = new Date('2026-12-02T12:00:00Z');
  const old = { sha: 'c'.repeat(40), pr: 1, at: '2026-12-01T10:00:00Z', ok: true };
  const recent = (h: number) => ({ sha: 'd'.repeat(40), pr: 2, at: new Date(now.getTime() - h * 3600_000).toISOString(), ok: true });
  fs.writeFileSync(path.join(deployDir, 'auto-history.json'), JSON.stringify([old, recent(1), recent(5)]));
  const ok = await deploy.requestAutoDeploy(12, 'William', { gh: fakeGitHub().gh, now });
  assert.equal(ok.ok, true, ok.reason);
  fs.rmSync(path.join(deployDir, 'request.json'));
  const limited = await deploy.requestAutoDeploy(12, 'William', { gh: fakeGitHub().gh, now });
  assert.equal(limited.ok, false);
  assert.match(limited.reason!, /limit of 3 self-deploys/);
  assert.match(deploy.describeAutoDeploy(now), /3 of 3 self-deploys used/);
});

test('the Sekre report: one line on success, and a failure pauses auto-deploy and marks the commit', () => {
  deploy.setAutoDeploy(true, 'William', CHAT, 31714);
  fs.writeFileSync(path.join(deployDir, 'auto-history.json'), JSON.stringify([{ sha: MERGED, pr: 12, at: new Date().toISOString() }]));
  const base = { sha: MERGED, previous: RUNNING, message: '', chatId: CHAT, threadId: 31714, finishedAt: new Date().toISOString(), auto: true, pr: 12, prTitle: 'Usage log' };

  const good = deploy.finishAutoDeploy({ ...base, ok: true });
  assert.equal(good, '🤖 Auto-deploy PR #12 "Usage log": aaaaaaa → bbbbbbb ✅ live.');
  assert.equal(good.split('\n').length, 1);
  assert.equal(deploy.autoDeploySettings().enabled, true);
  assert.equal(deploy.autoDeployHistory()[0].ok, true);

  const refused = deploy.finishAutoDeploy({ ...base, ok: false, refused: true, message: 'The limit of 3 self-deploys in 24 hours is reached.' });
  assert.match(refused, /⛔ refused by the server, nothing changed: The limit of 3/);
  assert.equal(deploy.autoDeploySettings().enabled, true, 'a refusal by the rules does not pause it');
  assert.deepEqual(deploy.badShas(), []);

  const bad = deploy.finishAutoDeploy({ ...base, ok: false, stage: 'the health check after the switch', rolledBack: true, message: 'log…\n[12:00:01] the bot did not report itself started within 180s' });
  assert.match(bad, /^🤖 Auto-deploy PR #12 "Usage log": aaaaaaa → bbbbbbb ❌ failed the health check after the switch, rolled back, on aaaaaaa again\. Auto-deploy is now off/);
  assert.match(bad, /did not report itself started/);
  assert.equal(deploy.autoDeploySettings().enabled, false);
  assert.match(deploy.autoDeploySettings().pausedReason!, /PR #12/);
  assert.deepEqual(deploy.badShas(), [MERGED]);

  const early = deploy.finishAutoDeploy({ ...base, ok: false, stage: 'the pre-flight tests', rolledBack: false, message: 'not ok 3 - x' });
  assert.match(early, /failed the pre-flight tests, nothing switched, still on aaaaaaa/);
  const worst = deploy.finishAutoDeploy({ ...base, ok: false, stage: 'the health check after the switch', rollbackFailed: true, message: '' });
  assert.match(worst, /rollback to aaaaaaa did not come up cleanly either, so the owner has to check the server/);
});

test('self-deploys skip the waiting notice, manual deploys keep it', () => {
  const waiting = { sha: MERGED, waitingFor: '1 answer', chatId: CHAT };
  assert.equal(deploy.announceWaiting(waiting), true);
  assert.equal(deploy.announceWaiting({ ...waiting, auto: true }), false);
});

test('the bot writes health.json when it has started, for the host to wait on', () => {
  deploy.markStarted({ username: 'sekre_bot' });
  const health = JSON.parse(fs.readFileSync(path.join(deployDir, 'health.json'), 'utf8'));
  assert.equal(health.pid, process.pid);
  assert.ok(Date.now() - new Date(health.startedAt).getTime() < 5_000);
  const source = fs.readFileSync(new URL('../src/secretary/deploy.ts', import.meta.url), 'utf8');
  assert.match(source, /BOT_HEALTH_V1/, 'the marker the host deploy script looks for');
});

test('the dry boot (--self-check) loads the whole bot and exits without connecting anywhere', async () => {
  const { spawnSync } = await import('node:child_process');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'self-check-'));
  try {
    const run = spawnSync(process.execPath, ['--import', 'tsx', 'src/index.ts', '--self-check'], {
      cwd: path.resolve(path.dirname(new URL(import.meta.url).pathname), '..'),
      env: { PATH: process.env.PATH, HOME: scratch, TELEGRAM_BOT_TOKEN: '123:test', DATA_DIR: path.join(scratch, 'data'), WORKSPACE_DIR: path.join(scratch, 'ws'), CLAUDEGRAM_ENV_PATH: path.join(scratch, 'none.env') },
      encoding: 'utf8',
      timeout: 90_000,
    });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.match(run.stdout, /SELF-CHECK OK/);
    assert.equal(fs.existsSync(path.join(scratch, 'data', 'deploy', 'health.json')), false, 'a dry boot never claims to be a started bot');
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});


test("a self-deploy the review held back: card text, the owner's override request keeps every host check", () => {
  deploy.setAutoDeploy(true, 'William', CHAT, 31714);
  const review = {
    outcome: 'unsure' as const,
    items: [
      { sha: 'c'.repeat(40), subject: 'Prompt diet', verdict: 'approve' as const, summary: 'ok' },
      { sha: MERGED, verdict: 'unsure' as const, summary: 'A large change.', concerns: ['could not confirm the notes logic'], commits: ['d'.repeat(40), MERGED] },
    ],
  };
  const text = deploy.finishAutoDeploy({ ok: false, refused: true, auto: true, sha: MERGED, previous: RUNNING, pr: 12, prTitle: 'Usage log', message: '', chatId: CHAT, threadId: 31714, finishedAt: new Date().toISOString(), review });
  assert.match(text, /Self-deploy held back · PR #12\nUsage log\n.*nothing changed, still running/);
  assert.match(text, /❓ Claude's review could not confirm it is safe/);
  assert.match(text, /1\. could not confirm the notes logic/);
  assert.match(text, /Owner decides\n✅ Deploy anyway/);
  assert.deepEqual(deploy.unapprovedCommits(review), ['d'.repeat(40), MERGED]);

  deploy.holdDeploy({ sha: MERGED, previous: RUNNING, pr: 12, chatId: CHAT, threadId: 31714, review, heldAt: new Date().toISOString() });
  const held = deploy.findHeldDeploy(MERGED.slice(0, 12))!;
  assert.equal(held.pr, 12);
  assert.equal(deploy.requestOwnerApprovedDeploy(held, 'William'), undefined);
  const request = JSON.parse(fs.readFileSync(path.join(deployDir, 'request.json'), 'utf8'));
  assert.equal(request.auto, true, 'still a self-deploy: the host runs the tests, dry boot and rollback');
  assert.deepEqual(request.ownerApproved, ['d'.repeat(40), MERGED]);
  assert.equal(deploy.findHeldDeploy(MERGED.slice(0, 12)), undefined, 'answered once');
  assert.match(deploy.requestOwnerApprovedDeploy(held, 'William')!, /already waiting/);
});


test('the held card: structured HTML, one review per commit (a one-commit span is not repeated), file refs as code, fits one message', () => {
  const concern = (where: string) => `${where} - \`ownOk\` lets the asker approve <their> own call & skip the second person. ` + 'More detail. '.repeat(80);
  const review = {
    outcome: 'reject' as const,
    items: [
      { sha: MERGED, subject: 'phone_talk: the asker may OK their own call', verdict: 'reject' as const, summary: 'Removes the second-person OK.', concerns: [concern('src/secretary/talk.ts:295-296'), concern('src/secretary/group.ts:803-805 and src/secretary/talk.ts:318-324')] },
      { sha: MERGED, verdict: 'reject' as const, summary: 'Same, as a span.', concerns: ['x.ts:1 - repeated'], commits: [MERGED] },
    ],
  };
  const card = deploy.heldDeployCard({ ok: false, refused: true, auto: true, sha: MERGED, previous: RUNNING, pr: 31, prTitle: 'Self OK', message: '', chatId: CHAT, finishedAt: '', review });
  assert.match(card.html, /^🤖 <b>Self-deploy held back<\/b> · PR #31\n<i>Self OK<\/i>\n<code>/);
  assert.match(card.html, /⛔ <b>Claude's review found a problem<\/b>/);
  assert.doesNotMatch(card.html, /Same, as a span|repeated/, 'the one-commit span repeats the commit review: left out');
  assert.match(card.html, /1\. <code>talk\.ts:295-296<\/code>\n {3}<code>ownOk<\/code> lets the asker approve &lt;their&gt; own call &amp; skip/);
  assert.match(card.html, /2\. <code>group\.ts:803-805, talk\.ts:318-324<\/code>/);
  assert.ok(card.html.length < 4000, `fits one message (${card.html.length})`);
  assert.doesNotMatch(card.plain, /<\/?(b|i|code)>|&amp;/, 'plain text has no markup');
  assert.match(card.plain, /approve <their> own call & skip/);
  // Long concerns are cut at a sentence end, never mid-word.
  for (const line of card.plain.split('\n').filter((l) => l.startsWith('   '))) assert.match(line, /[.…]$/);
});

test('never a deadlock: a self-deploy asked during another deploy is queued (or upgrades the waiting one), never "try again later"', async () => {
  deploy.setAutoDeploy(true, 'William', CHAT, 31714);
  // A deploy in progress (the host took its request): this one is queued behind it.
  fs.writeFileSync(path.join(deployDir, 'processing.json'), JSON.stringify({ sha: 'e'.repeat(40) }));
  const behind = await deploy.requestAutoDeploy(12, 'William', { gh: fakeGitHub().gh });
  assert.equal(behind.ok, true, behind.reason);
  assert.equal(behind.queued, 'behind');
  assert.match(deploy.deployQueuedNote(behind.queued), /queued and starts right after it/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(deployDir, 'request.json'), 'utf8')).sha, MERGED);
  fs.rmSync(path.join(deployDir, 'processing.json'));

  // A waiting request for an older commit: replaced by the newer one, which includes it.
  fs.writeFileSync(path.join(deployDir, 'request.json'), JSON.stringify({ sha: 'f'.repeat(40), auto: true }));
  const up = await deploy.requestAutoDeploy(12, 'William', { gh: fakeGitHub({ [`compare/${'f'.repeat(40)}...${MERGED}`]: { status: 'ahead' } }).gh });
  assert.equal(up.queued, 'upgraded');
  assert.equal(JSON.parse(fs.readFileSync(path.join(deployDir, 'request.json'), 'utf8')).sha, MERGED);

  // A waiting request for a newer commit stays: this one is already included.
  fs.writeFileSync(path.join(deployDir, 'request.json'), JSON.stringify({ sha: 'c'.repeat(40), auto: true }));
  const older = await deploy.requestAutoDeploy(12, 'William', { gh: fakeGitHub({ [`compare/${'c'.repeat(40)}...${MERGED}`]: { status: 'behind' } }).gh });
  assert.equal(older.ok, false);
  assert.match(older.reason!, /newer deploy .* already queued .* Do not wait/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(deployDir, 'request.json'), 'utf8')).sha, 'c'.repeat(40));
});
