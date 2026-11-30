import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-test-'));
process.env.CLAUDEGRAM_ENV_PATH = path.join(dataDir, 'no-such.env');
process.env.TELEGRAM_BOT_TOKEN = 'test-token';
process.env.DATA_DIR = dataDir;

const deploy = await import('../src/secretary/deploy.js');
const deployDir = path.join(dataDir, 'deploy');

after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

test('the bot reports what is running, for the deploy script to wait on', () => {
  deploy.writeActivity({ answers: 2, jobs: 1, privateChats: 0 });
  const written = JSON.parse(fs.readFileSync(path.join(deployDir, 'activity.json'), 'utf8'));
  assert.equal(written.answers, 2);
  assert.equal(written.jobs, 1);
  assert.equal(written.privateChats, 0);
  assert.ok(Date.now() - new Date(written.updatedAt).getTime() < 5_000);

  deploy.writeActivity({ answers: 0, jobs: 0, privateChats: 0 });
  assert.equal(JSON.parse(fs.readFileSync(path.join(deployDir, 'activity.json'), 'utf8')).answers, 0);
});

test('a waiting notice and a result from the deploy script are each taken once', () => {
  assert.equal(deploy.takeDeployWaiting(), undefined);
  const waiting = { sha: 'a'.repeat(40), waitingFor: '1 answer, 1 background job', maxWaitMinutes: 120, chatId: 555000111 };
  fs.writeFileSync(path.join(deployDir, 'waiting.json'), JSON.stringify(waiting));
  assert.deepEqual(deploy.takeDeployWaiting(), waiting);
  assert.equal(deploy.takeDeployWaiting(), undefined);

  const result = { ok: true, sha: 'b'.repeat(40), message: '', chatId: 555000111, finishedAt: new Date().toISOString() };
  fs.writeFileSync(path.join(deployDir, 'result.json'), JSON.stringify(result));
  assert.deepEqual(deploy.takeDeployResult(), result);
  assert.equal(deploy.takeDeployResult(), undefined);
});

test('confirming needs a deploy that was shown first', () => {
  assert.match(deploy.confirmDeploy(-1001234500000, 'abc1234', 'Dana (@dana_k)', undefined, true) ?? '', /no deploy waiting/i);
  assert.equal(fs.existsSync(path.join(deployDir, 'request.json')), false);
});
