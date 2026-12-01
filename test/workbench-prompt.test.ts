import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// Configuration is read from the environment at import time: a workbench deployment.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-prompt-test-'));
process.env.CLAUDEGRAM_ENV_PATH = path.join(dataDir, 'no-such.env');
process.env.TELEGRAM_BOT_TOKEN = 'test-token';
process.env.DATA_DIR = dataDir;
process.env.SANDBOX_SOCKET = '/run/sandbox/runner.sock';
process.env.SANDBOX_BACKEND = 'workbench';
process.env.BOT_REPO_URL = 'https://github.com/example/bot';

const { buildSystemPrompt } = await import('../src/secretary/agent.js');

after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

test('on a workbench the secretary reaches for curl, then Lightpanda, and Chromium last', () => {
  const group = { chatId: -1001234567890, title: 'T', enabled: true, enabledAt: '2026-12-01T00:00:00Z', enabledBy: 1 };
  const prompt = buildSystemPrompt(group, 'Sekre');
  const curl = prompt.indexOf('First curl or Python');
  const lightpanda = prompt.indexOf('Next Lightpanda');
  const chromium = prompt.indexOf('Use Chromium only when Lightpanda');
  assert.ok(curl > 0 && curl < lightpanda && lightpanda < chromium, 'the three tools come in that order');
  assert.match(prompt, /lightpanda fetch --dump markdown/);
  assert.match(prompt, /installed at \$CHROMIUM/, 'Chromium is still there for what Lightpanda cannot do');
  assert.match(prompt, /one browser for the whole job/);
  assert.match(prompt, /never sleep inside a command to wait for something/, 'a sleeping command holds up the group');
});

test('the secretary may merge its own pull requests only for the owner or a manager, and deploying stays with the owner', () => {
  const group = { chatId: -1001234567890, title: 'T', enabled: true, enabledAt: '2026-12-01T00:00:00Z', enabledBy: 1 };
  const prompt = buildSystemPrompt(group, 'Sekre');
  assert.match(prompt, /Never push to main itself/);
  assert.match(prompt, /owner or a manager of this group asks you to merge[\s\S]*gh pr merge --squash[\s\S]*do not merge for anyone else/);
  assert.match(prompt, /\/deploy main and confirms/);
  assert.match(prompt, /auto-deploy on \(\/autodeploy on\)[\s\S]*request_self_deploy/, 'self-deploy only when the owner switched it on');
});
