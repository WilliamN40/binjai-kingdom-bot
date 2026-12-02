/**
 * Drives the host's deploy/deploy.sh against a scratch git repository, with fake docker, sudo
 * and systemctl on PATH, to check the self-deploy rules the host enforces on its own: the kill
 * switch, the daily limit, main-only and forward-only commits, sensitive files, the pre-flight
 * (tests + dry boot) and the automatic rollback when the new version does not come up.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.resolve(here, '..', 'deploy', 'deploy.sh');
const hasTools = ['git', 'python3', 'bash'].every((tool) => spawnSync('sh', ['-c', `command -v ${tool}`]).status === 0);
const skip = hasTools ? false : 'needs git, python3 and bash';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-script-test-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_NOSYSTEM: '1', HOME: root };
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'init.defaultBranch=main', ...args], { cwd, env: gitEnv, encoding: 'utf8' }).trim();

function write(file: string, text: string, mode?: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  if (mode) fs.chmodSync(file, mode);
}

// Fake commands. docker's behaviour is steered by env vars, and every call is logged.
const bin = path.join(root, 'bin');
write(path.join(bin, 'sudo'), '#!/bin/sh\n[ "$1" = "-u" ] && shift 2\nexec "$@"\n', 0o755);
write(path.join(bin, 'systemctl'), '#!/bin/sh\nexit 0\n', 0o755);
write(path.join(bin, 'chown'), '#!/bin/sh\nexit 0\n', 0o755);
write(
  path.join(bin, 'docker'),
  `#!/bin/bash
echo "docker $*" >> "$FAKE_LOG"
head_sha() { git -C "$APP_DIR" rev-parse HEAD; }
healthy() { case " $FAKE_HEALTHY " in *" $(head_sha) "*) return 0;; esac; return 1; }
case "$1" in
  build) exit 0 ;;
  run)
    if [[ "$*" == *--self-check* ]]; then [ -n "$FAKE_BOOT_FAIL" ] && { echo "Error: boom"; exit 1; }; echo "SELF-CHECK OK"; exit 0; fi
    if [[ "$*" == *binjaibot-preflight-test:* ]]; then
      touch "$APP_DIR/tests-started"
      [ -n "$FAKE_TESTS_SLEEP" ] && sleep "$FAKE_TESTS_SLEEP"
      echo "tests ran"; exit "\${FAKE_TESTS_RC:-0}"
    fi
    exit 0 ;;
  compose)
    if [ "$2" = "up" ] && healthy; then
      python3 -c 'import json,sys,datetime; open(sys.argv[1],"w").write(json.dumps({"startedAt": datetime.datetime.now(datetime.timezone.utc).isoformat()}))' "$APP_DIR/data/deploy/health.json"
    fi
    exit 0 ;;
  exec)
    # The running bot: unpacking the new tree, cleaning up, or Claude's review (--review-deploy).
    if [[ "$*" != *--review-deploy* ]]; then cat > /dev/null 2>&1 || true; exit 0; fi
    cat > /dev/null
    label="$*"
    mode="\${FAKE_REVIEW:-approve}"
    if [ "$mode" = "approve-after-tests-start" ]; then
      # Approves only once the pre-flight tests have started: proves they run during the review.
      for _ in $(seq 100); do [ -f "$APP_DIR/tests-started" ] && break; sleep 0.1; done
      [ -f "$APP_DIR/tests-started" ] || { echo "REVIEW-UNSURE tests never started during the review"; exit 2; }
      mode=approve
    fi
    if [ "$mode" = "reject-commit" ]; then
      case "$label" in *"the span of"*) mode=approve ;; *) mode=reject ;; esac
    fi
    if [ "$mode" = "reject-c2" ]; then
      case "$label" in *'"c2"'*) mode=reject ;; *) mode=approve ;; esac
    fi
    case "$mode" in
      reject) echo "REVIEW-REJECT Adds a wallet payment path. | src/pay.ts:3 - bypasses the Pay tap"; exit 1 ;;
      unsure) echo "REVIEW-UNSURE A very large change. | could not confirm the notes logic"; exit 2 ;;
      silent) exit 1 ;;
      *) echo "REVIEW-APPROVE Logs skills."; exit 0 ;;
    esac ;;
  inspect)
    if [[ "$*" == *StartedAt* ]]; then
      if [ -n "$FAKE_NOT_RECREATED" ]; then echo "2020-01-01T00:00:00.123456789Z"; else date -u +%Y-%m-%dT%H:%M:%S.123456789Z; fi
    elif [ -n "$FAKE_NOT_RECREATED" ] || healthy; then echo "true 0"; else echo "true 4"; fi ;;
  *) exit 0 ;;
esac
`,
  0o755,
);

// origin: main has base → c2 (ordinary change) → c2b (a follow-up) → c3 (touches package.json); "side" has c4 (never merged).
const origin = path.join(root, 'origin.git');
const seed = path.join(root, 'seed');
fs.mkdirSync(seed);
git(seed, 'init', '-q');
write(path.join(seed, 'src/secretary/deploy.ts'), '// BOT_HEALTH_V1\n');
write(path.join(seed, 'deploy/binjaibot-deploy.path'), '[Path]\n');
write(path.join(seed, 'deploy/binjaibot-deploy.service'), '[Service]\n');
write(path.join(seed, 'package.json'), '{}\n');
git(seed, 'add', '-A');
git(seed, 'commit', '-qm', 'base');
const base = git(seed, 'rev-parse', 'HEAD');
write(path.join(seed, 'src/feature.ts'), 'export const x = 1;\n');
git(seed, 'add', '-A');
git(seed, 'commit', '-qm', 'c2');
const c2 = git(seed, 'rev-parse', 'HEAD');
write(path.join(seed, 'src/feature.ts'), 'export const x = 2;\n');
git(seed, 'add', '-A');
git(seed, 'commit', '-qm', 'c2b follow-up');
const c2b = git(seed, 'rev-parse', 'HEAD');
write(path.join(seed, 'package.json'), '{"dependencies":{}}\n');
git(seed, 'add', '-A');
git(seed, 'commit', '-qm', 'c3 deps');
const c3 = git(seed, 'rev-parse', 'HEAD');
git(seed, 'checkout', '-q', '-b', 'side', c2);
write(path.join(seed, 'src/side.ts'), 'export const y = 2;\n');
git(seed, 'add', '-A');
git(seed, 'commit', '-qm', 'c4 side');
const c4 = git(seed, 'rev-parse', 'HEAD');
execFileSync('git', ['clone', '-q', '--bare', seed, origin], { env: gitEnv });

let n = 0;
/** A fresh checkout of the app at `at`, with a request written. */
function setup(request: Record<string, unknown>, opts: { at?: string; auto?: boolean; env?: string; history?: number; bad?: string[] } = {}) {
  const app = path.join(root, `app${++n}`);
  execFileSync('git', ['clone', '-q', origin, app], { env: gitEnv });
  git(app, 'checkout', '-q', '--detach', opts.at ?? base);
  const dir = path.join(app, 'data', 'deploy');
  fs.mkdirSync(dir, { recursive: true });
  write(path.join(app, '.env'), opts.env ?? 'DEPLOY_FROM_CHAT=true\n');
  if (opts.auto !== false) write(path.join(dir, 'autodeploy.json'), JSON.stringify({ enabled: opts.auto ?? true, chatId: -100 }));
  if (opts.history) write(path.join(dir, 'host-auto-history'), Array.from({ length: opts.history }, () => `${Math.floor(Date.now() / 1000) - 60} ${'e'.repeat(40)}`).join('\n') + '\n');
  if (opts.bad) write(path.join(dir, 'bad-shas.json'), JSON.stringify(opts.bad));
  write(path.join(dir, 'request.json'), JSON.stringify({ chatId: -100, threadId: 7, ref: 'main', requestedBy: 'x', at: new Date().toISOString(), ...request }));
  return { app, dir };
}

function deploy(app: string, env: Record<string, string> = {}) {
  const log = path.join(app, 'fake.log');
  const run = spawnSync('bash', [script], {
    env: {
      ...gitEnv,
      PATH: `${bin}:${process.env.PATH}`,
      APP_DIR: app,
      APP_USER: 'nobody',
      FAKE_LOG: log,
      DEPLOY_SETTLE_SECONDS: '0',
      DEPLOY_HEALTH_TIMEOUT_SECONDS: '2',
      DEPLOY_HEALTH_POLL_SECONDS: '1',
      DEPLOY_POLL_SECONDS: '1',
      DEPLOY_SYSTEMD_DIR: path.join(app, 'systemd'),
      DEPLOY_TMP_DIR: root,
      DEPLOY_REVIEW_DIR: path.join(app, 'review-state'),
      ...env,
    },
    encoding: 'utf8',
    timeout: 60_000,
  });
  const dir = path.join(app, 'data', 'deploy');
  const result = JSON.parse(fs.readFileSync(path.join(dir, 'result.json'), 'utf8'));
  const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
  const settings = fs.existsSync(path.join(dir, 'autodeploy.json')) ? JSON.parse(fs.readFileSync(path.join(dir, 'autodeploy.json'), 'utf8')) : {};
  const bad = fs.existsSync(path.join(dir, 'bad-shas.json')) ? JSON.parse(fs.readFileSync(path.join(dir, 'bad-shas.json'), 'utf8')) : [];
  return { status: run.status, result, calls, head: git(app, 'rev-parse', 'HEAD'), settings, bad, stderr: run.stderr };
}

const auto = (sha: string) => ({ sha, auto: true, pr: 9, prTitle: 'Log skills' });

test('host: a self-deploy is refused while auto-deploy is off, and by AUTO_DEPLOY_DISABLED even when it is on', { skip }, () => {
  const off = setup(auto(c2), { auto: false });
  const r1 = deploy(off.app);
  assert.equal(r1.result.ok, false);
  assert.equal(r1.result.refused, true);
  assert.match(r1.result.message, /off/);
  assert.equal(r1.head, base, 'nothing was checked out');
  assert.doesNotMatch(r1.calls, /compose|build|run/, 'docker was not touched');

  const disabled = setup(auto(c2), { env: 'AUTO_DEPLOY_DISABLED=true\n' });
  const r2 = deploy(disabled.app);
  assert.equal(r2.result.refused, true);
  assert.match(r2.result.message, /AUTO_DEPLOY_DISABLED/);
  assert.equal(r2.head, base);
});

test('host: only commits on main, newer than what runs and free of sensitive files are self-deployed', { skip }, () => {
  const side = deploy(setup(auto(c4)).app);
  assert.equal(side.result.refused, true);
  assert.match(side.result.message, /not on main/);
  assert.equal(side.head, base);

  const backwards = deploy(setup(auto(base), { at: c2 }).app);
  assert.equal(backwards.result.refused, true);
  assert.match(backwards.result.message, /not newer/);
  assert.equal(backwards.head, c2);

  const deps = deploy(setup(auto(c3)).app);
  assert.equal(deps.result.refused, true);
  assert.match(deps.result.message, /package\.json/);
  assert.equal(deps.head, base);
  assert.doesNotMatch(deps.calls, /compose/);
});

test('host: the daily limit and commits that already failed are refused', { skip }, () => {
  const limited = deploy(setup(auto(c2), { history: 3 }).app);
  assert.equal(limited.result.refused, true);
  assert.match(limited.result.message, /limit of 3/);
  assert.equal(limited.head, base);

  const bad = deploy(setup(auto(c2), { bad: [c2] }).app);
  assert.equal(bad.result.refused, true);
  assert.match(bad.result.message, /already failed/);
});

test('host: failing pre-flight tests or dry boot leave the running bot untouched and switch auto-deploy off', { skip }, () => {
  const tests = deploy(setup(auto(c2)).app, { FAKE_TESTS_RC: '1', FAKE_HEALTHY: `${base} ${c2}` });
  assert.equal(tests.result.ok, false);
  assert.equal(tests.result.refused, undefined);
  assert.equal(tests.result.stage, 'the pre-flight tests');
  assert.equal(tests.result.rolledBack, false);
  assert.equal(tests.head, base, 'not switched');
  assert.doesNotMatch(tests.calls, /compose up/);
  assert.equal(tests.settings.enabled, false);
  assert.match(tests.settings.pausedReason, /pre-flight tests/);
  assert.deepEqual(tests.bad, [c2]);
  assert.match(tests.calls, /run --rm --name binjaibot-pf-\w+-test --network none .*binjaibot-preflight-test/, 'tests run without network');

  const boot = deploy(setup(auto(c2)).app, { FAKE_BOOT_FAIL: '1', FAKE_HEALTHY: `${base} ${c2}` });
  assert.equal(boot.result.stage, 'the dry boot');
  assert.match(boot.result.message.trim().split('\n').pop() ?? '', /pre-flight failed: Error: boom/, 'the last line (all the chat shows) names the error');
  assert.equal(boot.head, base);
  assert.doesNotMatch(boot.calls, /compose up/);
  assert.equal(boot.settings.enabled, false);
});

test('host: a healthy self-deploy goes live and reports its PR', { skip }, () => {
  const { app, dir } = setup(auto(c2));
  const r = deploy(app, { FAKE_HEALTHY: `${base} ${c2}` });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.result.ok, true);
  assert.equal(r.result.auto, true);
  assert.equal(r.result.pr, 9);
  assert.equal(r.result.prTitle, 'Log skills');
  assert.equal(r.result.previous, base);
  assert.equal(r.head, c2);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'current.json'), 'utf8')).sha, c2);
  assert.match(r.calls, /--self-check/);
  assert.match(r.calls, /--read-only .*-e HOME=\/tmp\/home|-e HOME=\/tmp\/home .*--read-only/, 'the dry boot gets a writable HOME (the image\'s is read-only there)');
  assert.ok(r.calls.indexOf('--self-check') < r.calls.indexOf('compose up'), 'the dry boot comes before the switch');
  assert.match(r.calls, /docker exec -i binjaibot node dist\/index\.js --review-deploy/, 'the running bot reviews the diff');
  assert.ok(r.calls.indexOf('--review-deploy') < r.calls.indexOf('--self-check'), 'the review comes before the pre-flight');
  assert.equal(r.settings.enabled, true, 'stays on');
  assert.equal(fs.readFileSync(path.join(dir, 'host-auto-history'), 'utf8').trim().split('\n').length, 1);
});

test('host: a self-deploy that does not come up healthy is rolled back by itself', { skip }, () => {
  const { app, dir } = setup(auto(c2));
  const r = deploy(app, { FAKE_HEALTHY: base });
  assert.equal(r.result.ok, false);
  assert.equal(r.result.rolledBack, true);
  assert.equal(r.result.stage, 'the health check after the switch');
  assert.equal(r.head, base, 'back on the previous commit');
  assert.equal((r.calls.match(/compose up/g) ?? []).length, 2, 'started the new one, then the old one again');
  assert.equal(r.settings.enabled, false);
  assert.deepEqual(r.bad, [c2]);
  assert.equal(fs.existsSync(path.join(dir, 'current.json')), false, 'the failed commit is never recorded as running');
});

test('host: a manual /deploy works as before, without the self-deploy checks', { skip }, () => {
  const { app } = setup({ sha: c3 }, { auto: false });
  const r = deploy(app, { FAKE_HEALTHY: `${base} ${c3}` });
  assert.equal(r.result.ok, true);
  assert.equal(r.result.auto, undefined);
  assert.equal(r.head, c3, 'the owner may deploy dependency changes');
  assert.doesNotMatch(r.calls, /preflight|self-check/);
});

test('host: when the image did not change (docs-only), the untouched running bot counts as healthy', { skip }, () => {
  const { app } = setup(auto(c2));
  const r = deploy(app, { FAKE_NOT_RECREATED: '1' });
  assert.equal(r.result.ok, true, r.result.message);
  assert.equal(r.head, c2);
});


test("host: Claude's review must approve; a rejection or no verdict refuses before the pre-flight, with the review in the result", { skip }, () => {
  for (const [mode, reason, outcome] of [
    ['reject', /safety review found a problem/, 'reject'],
    ['unsure', /could not confirm it is safe; the owner decides/, 'unsure'],
    ['silent', /could not confirm it is safe/, 'unsure'],
  ] as const) {
    const { app } = setup(auto(c2));
    const r = deploy(app, { FAKE_HEALTHY: `${base} ${c2}`, FAKE_REVIEW: mode });
    assert.equal(r.result.ok, false);
    assert.equal(r.result.refused, true);
    assert.match(r.result.message, reason);
    assert.equal(r.result.review.outcome, outcome, mode);
    assert.ok(r.result.review.items.some((i: { verdict: string }) => i.verdict === outcome), 'the report names the verdict');
    assert.equal(r.head, base, 'the running version is untouched');
    assert.doesNotMatch(r.calls, /--self-check|compose up/, 'no pre-flight, no switch');
  }
});

test('host: the reviewer gets the new tree to read, verdicts are kept in the root-only folder, and commits the owner approved skip the review', { skip }, () => {
  const { app } = setup(auto(c2));
  const r = deploy(app, { FAKE_HEALTHY: `${base} ${c2}` });
  assert.equal(r.result.ok, true, r.result.message);
  assert.match(r.calls, /docker exec -i binjaibot sh -c rm -rf \/tmp\/review && mkdir -p \/tmp\/review && tar -x -C \/tmp\/review/, 'the new version is unpacked for the reviewer');
  assert.match(r.calls, /--review-deploy commit [0-9a-f]{7} "c2" .* --repo \/tmp\/review/);
  const cache = JSON.parse(fs.readFileSync(path.join(app, 'review-state', 'reviews.json'), 'utf8'));
  assert.equal(cache[c2].verdict, 'approve');
  assert.equal(fs.statSync(path.join(app, 'review-state')).mode & 0o777, 0o700);

  const owner = setup({ ...auto(c2), ownerApproved: [c2] });
  const o = deploy(owner.app, { FAKE_HEALTHY: `${base} ${c2}`, FAKE_REVIEW: 'reject' });
  assert.equal(o.result.ok, true, 'the owner approved the one new commit');
  assert.doesNotMatch(o.calls, /--review-deploy/);
});

test('host: a commit rejected on its own is cleared when the span review (net change with the later commits) approves', { skip }, () => {
  const { app } = setup(auto(c2b));
  const r = deploy(app, { FAKE_HEALTHY: `${base} ${c2b}`, FAKE_REVIEW: 'reject-c2' });
  assert.equal(r.result.ok, true, r.result.message);
  assert.match(r.calls, /--review-deploy the span of 2 commits/);
  const cache = JSON.parse(fs.readFileSync(path.join(app, 'review-state', 'reviews.json'), 'utf8'));
  assert.equal(cache[c2].verdict, 'span');
  assert.equal(cache[c2b].verdict, 'approve');
});

test('host: the pre-flight tests run while Claude reviews; the dry boot (real .env) waits for the approval', { skip }, () => {
  const { app } = setup(auto(c2));
  const r = deploy(app, { FAKE_HEALTHY: `${base} ${c2}`, FAKE_REVIEW: 'approve-after-tests-start' });
  assert.equal(r.result.ok, true, `the review answers only once the tests have started: ${r.result.message}`);
  assert.ok(r.calls.lastIndexOf('--review-deploy') < r.calls.indexOf('--self-check'), 'the dry boot comes after the review');
  assert.match(r.calls, /compose -f \S+\.boot\.yml -p binjaibot-pf-boot build -q/, 'images are built with the cached builder');
  assert.equal(fs.readdirSync(root).filter((f) => f.startsWith('binjaibot-preflight.')).length, 0, 'pre-flight files cleaned up');
});

test('host: a rejection stops the pre-flight that runs beside the review (nothing left running)', { skip }, () => {
  const { app } = setup(auto(c2));
  const started = Date.now();
  const r = deploy(app, { FAKE_HEALTHY: `${base} ${c2}`, FAKE_REVIEW: 'reject', FAKE_TESTS_SLEEP: '30' });
  assert.ok(Date.now() - started < 20_000, 'did not wait for the 30 s tests');
  assert.equal(r.result.refused, true);
  assert.equal(r.result.review.outcome, 'reject');
  assert.equal(r.head, base);
  assert.doesNotMatch(r.calls, /--self-check|compose up/, 'no dry boot, no switch');
  assert.match(r.calls, /rm -f binjaibot-pf-\w+-test binjaibot-pf-\w+-boot/, 'its containers are removed');
  assert.deepEqual(r.bad, [], 'a refusal is not a failed commit');
  assert.notEqual(r.settings.enabled, false, 'auto-deploy stays on');
});

test('host: a single rejected commit is not reviewed a second time as a "span" of itself', { skip }, () => {
  const { app } = setup(auto(c2));
  const r = deploy(app, { FAKE_HEALTHY: `${base} ${c2}`, FAKE_REVIEW: 'reject-commit' });
  assert.equal(r.result.ok, false);
  assert.equal(r.result.review.outcome, 'reject');
  assert.equal(r.result.review.items.length, 1, 'one review, shown once');
  assert.equal(r.calls.match(/--review-deploy/g)?.length, 1);
  assert.doesNotMatch(r.calls, /the span of/);
});

test('host: a manual /deploy is not reviewed (the owner deploys it)', { skip }, () => {
  const { app } = setup({ sha: c2 });
  const r = deploy(app, { FAKE_HEALTHY: `${base} ${c2}`, FAKE_REVIEW_REJECT: '1' });
  assert.equal(r.result.ok, true);
  assert.doesNotMatch(r.calls, /--review-deploy/);
});
