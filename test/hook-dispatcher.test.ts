import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The bot's config is read on import, so give it what it needs first.
const dataDir = mkdtempSync(join(tmpdir(), 'hookdisp-data-'));
process.env.CLAUDEGRAM_ENV_PATH = join(dataDir, 'no-such.env');
process.env.TELEGRAM_BOT_TOKEN = 'test-token';
process.env.DATA_DIR = dataDir;
const { HOOK_DISPATCHER } = await import('../src/secretary/sandbox.js');

function runDispatcher(files: Record<string, string>, order: string[], event = '{"text":"hi"}') {
  const ws = mkdtempSync(join(tmpdir(), 'hookdisp-'));
  mkdirSync(join(ws, 'hooks'));
  for (const [name, body] of Object.entries(files)) writeFileSync(join(ws, 'hooks', name), body);
  const started = Date.now();
  const out = execFileSync('bash', ['-c', HOOK_DISPATCHER], {
    cwd: ws,
    input: event,
    env: { ...process.env, HOOK_FILES: order.join('\n'), TMPDIR: ws },
  }).toString();
  const lines = out.split('\n').filter(Boolean).map((line) => {
    const [file, code, so, se] = line.split('\t');
    return {
      file,
      code: Number(code),
      stdout: Buffer.from(so ?? '', 'base64').toString(),
      stderr: Buffer.from(se ?? '', 'base64').toString(),
    };
  });
  return { lines, ms: Date.now() - started };
}

test('hook dispatcher runs hooks side by side and reports them in the given order', () => {
  const slow = 'sleep 1; cat >/dev/null; echo done-$0\n';
  const { lines, ms } = runDispatcher(
    { 'a.sh': slow, 'b.sh': slow, 'c.sh': slow, 'd.sh': slow },
    ['d.sh', 'a.sh', 'c.sh', 'b.sh'],
  );
  assert.deepEqual(lines.map((l) => l.file), ['d.sh', 'a.sh', 'c.sh', 'b.sh']);
  assert.ok(lines.every((l) => l.code === 0 && l.stdout.startsWith('done-hooks/')));
  // Four 1-second hooks one after another would take 4 s.
  assert.ok(ms < 3600, `took ${ms} ms`);
});

test('hook dispatcher passes the event, keeps exit codes, stderr and missing files apart', () => {
  const { lines } = runDispatcher(
    {
      'echo.sh': 'cat\n',
      'fail.sh': 'echo oops >&2; exit 3\n',
      'tab.sh': 'printf "x\\ty\\nz"\n',
    },
    ['echo.sh', '', 'fail.sh', 'gone.py', 'tab.sh'],
    '{"text":"mahiru"}',
  );
  assert.deepEqual(lines.map((l) => l.file), ['echo.sh', 'fail.sh', 'gone.py', 'tab.sh']);
  assert.equal(lines[0].stdout, '{"text":"mahiru"}');
  assert.equal(lines[1].code, 3);
  assert.equal(lines[1].stderr.trim(), 'oops');
  assert.equal(lines[2].code, 127);
  assert.match(lines[2].stderr, /does not exist/);
  assert.equal(lines[3].stdout, 'x\ty\nz');
});

test('hook dispatcher with no hooks prints nothing', () => {
  const { lines } = runDispatcher({}, []);
  assert.equal(lines.length, 0);
});
