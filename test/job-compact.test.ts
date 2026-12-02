import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'job-compact-test-'));
process.env.CLAUDEGRAM_ENV_PATH = path.join(dataDir, 'no-such.env');
process.env.TELEGRAM_BOT_TOKEN = 'test-token';
process.env.DATA_DIR = dataDir;
process.env.CLAUDE_MODEL = 'claude-opus-5-5';
delete process.env.SECRETARY_JOB_COMPACT_WINDOW;

const { config } = await import('../src/config.js');
const { buildSecretaryOptions, jobCompactSettings } = await import('../src/secretary/agent.js');
const { RunTrace } = await import('../src/secretary/run-trace.js');

after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
const setWindow = (n: number) => ((config as { SECRETARY_JOB_COMPACT_WINDOW: number }).SECRETARY_JOB_COMPACT_WINDOW = n);
const group = { chatId: -1009200, title: 'T', enabled: true, enabledAt: '2026-12-01T00:00:00Z', enabledBy: 1 };
const options = (extra: Record<string, unknown>) =>
  buildSecretaryOptions({ group, question: 'build v15', asker: 'A', botName: 'S', trace: new RunTrace(), ...extra } as never, new AbortController(), []) as { settings?: unknown };

test('background jobs compact at 200k tokens by default, answers and tasks keep the default', () => {
  assert.equal(config.SECRETARY_JOB_COMPACT_WINDOW, 200_000);
  assert.deepEqual(options({ background: true }).settings, { autoCompactEnabled: true, autoCompactWindow: 200_000 });
  assert.equal(options({}).settings, undefined);
  assert.equal(options({ scheduled: true }).settings, undefined);
});

test('0 switches it off, and a window under the CLI minimum is raised to 100k', () => {
  try {
    setWindow(0);
    assert.deepEqual(jobCompactSettings({ background: true }), {});
    setWindow(50_000);
    assert.deepEqual(jobCompactSettings({ background: true }), { settings: { autoCompactEnabled: true, autoCompactWindow: 100_000 } });
  } finally {
    setWindow(200_000);
  }
});
