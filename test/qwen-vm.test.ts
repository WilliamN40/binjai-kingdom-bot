import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-vm-test-'));
process.env.CLAUDEGRAM_ENV_PATH = path.join(dataDir, 'no-such.env');
process.env.TELEGRAM_BOT_TOKEN = 'test-token';
process.env.DATA_DIR = dataDir;
process.env.ALLOWED_USER_IDS = '111';

const vm = await import('../src/secretary/qwen-vm.js');
const { isOwner } = await import('../src/secretary/state.js');

test('/qwen server commands: only the owner, only on its own card, once; the host result is read once', () => {
  assert.ok(isOwner(111));
  assert.throws(() => vm.newVmProposal(1, undefined, ' ', 'x', 'W'), /empty/);
  assert.throws(() => vm.newVmProposal(1, undefined, 'x'.repeat(vm.VM_COMMAND_MAX + 1), 'x', 'W'), /longer/);
  const p = vm.newVmProposal(-1, 7, 'uptime', 'check load', 'William');
  vm.setVmCardMessage(p.id, 55);
  assert.match(vm.renderVmCard(p), /uptime[\s\S]*Why: check load[\s\S]*Only the bot owner/);

  assert.equal(vm.decideVm(p.id, 222, 'Sean', true, Date.now(), 55).kind, 'refused');
  assert.equal(vm.decideVm(p.id, 111, 'William', true, Date.now(), 56).kind, 'refused');
  const requests = path.join(dataDir, 'qwen-vm', 'requests');
  assert.ok(!fs.existsSync(requests) || fs.readdirSync(requests).length === 0);

  const ok = vm.decideVm(p.id, 111, 'William', true, Date.now(), 55);
  assert.equal(ok.kind, 'approved');
  const req = JSON.parse(fs.readFileSync(path.join(requests, `${p.id}.json`), 'utf8'));
  assert.equal(req.command, 'uptime');
  assert.equal(req.approvedBy, 111);
  assert.equal((fs.statSync(path.join(requests, `${p.id}.json`)).mode & 0o077) === 0 || process.platform === 'win32', true);
  assert.equal(vm.decideVm(p.id, 111, 'William', true, Date.now(), 55).kind, 'refused');

  const old = vm.newVmProposal(-1, 7, 'df -h', '', 'William');
  vm.setVmCardMessage(old.id, 57);
  assert.match((vm.decideVm(old.id, 111, 'William', true, Date.now() + 2 * 3600_000, 57) as { why: string }).why, /expired/);

  fs.mkdirSync(path.join(dataDir, 'qwen-vm', 'results'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'qwen-vm', 'results', `${p.id}.json`), JSON.stringify({ id: p.id, code: 0, output: ' 10:00 up 3 days ' }));
  const results = vm.takeVmResults();
  assert.equal(results.length, 1);
  assert.equal(results[0].proposal.status, 'done');
  assert.equal(vm.renderVmResult(results[0]), '🖥 Server command finished (exit 0):\n\n10:00 up 3 days');
  assert.equal(vm.takeVmResults().length, 0);
  assert.equal(vm.renderVmResult({ ...results[0], refused: 'switched off' }), '🖥 The server did not run it: switched off');
});
