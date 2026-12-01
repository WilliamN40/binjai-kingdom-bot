import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'group-menu-test-'));
process.env.CLAUDEGRAM_ENV_PATH = path.join(dataDir, 'no-such.env');
process.env.TELEGRAM_BOT_TOKEN = 'test-token';
process.env.DATA_DIR = dataDir;

const hooks = await import('../src/secretary/hooks.js');
const { syncGroupMenu, GROUP_COMMANDS } = await import('../src/secretary/group.js');

after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

/** A stand-in for grammY's Api that records the menu calls. */
function fakeApi() {
  const calls: Array<{ method: string; commands?: Array<{ command: string }>; chat?: number }> = [];
  const api = {
    setMyCommands: async (commands: Array<{ command: string }>, other: { scope: { chat_id: number } }) => {
      calls.push({ method: 'set', commands, chat: other.scope.chat_id });
      return true;
    },
    deleteMyCommands: async (other: { scope: { chat_id: number } }) => {
      calls.push({ method: 'delete', chat: other.scope.chat_id });
      return true;
    },
  };
  return { api: api as never, calls };
}

test("a group's menu follows its hooks' commands, and Telegram is called only when the menu changes", async () => {
  const chatId = -1007770101;
  const { api, calls } = fakeApi();
  hooks.saveHook(chatId, { name: 'mon', file: 'mon.sh', description: 'status', createdBy: 'Parvez', commands: [{ command: 'mon', description: 'Machine status' }] });

  await syncGroupMenu(api, chatId);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'set');
  assert.equal(calls[0].chat, chatId);
  const names = calls[0].commands!.map((c) => c.command);
  assert.deepEqual(names.slice(0, GROUP_COMMANDS.length), GROUP_COMMANDS.map((c) => c.command), 'the built-in commands come first');
  assert.equal(names.at(-1), 'mon');

  await syncGroupMenu(api, chatId);
  hooks.saveHook(chatId, { name: 'mon', file: 'mon.sh', description: 'status, reworded', createdBy: 'Parvez' });
  await syncGroupMenu(api, chatId);
  assert.equal(calls.length, 1, 'same menu (a hook saved for another reason): no call');

  hooks.saveHook(chatId, { name: 'board', file: 'board.py', description: 'scores', createdBy: 'sean', commands: [{ command: 'leaderboard', description: 'Scores' }] });
  await syncGroupMenu(api, chatId);
  assert.equal(calls.length, 2, 'a new command updates the menu');
  assert.deepEqual(calls[1].commands!.slice(-2).map((c) => c.command), ['mon', 'leaderboard']);

  hooks.setHookEnabled(chatId, 'mon', false);
  hooks.removeHook(chatId, 'board');
  await syncGroupMenu(api, chatId);
  assert.deepEqual(calls.at(-1), { method: 'delete', chat: chatId }, 'no hook commands left: back to the shared menu');
  await syncGroupMenu(api, chatId);
  assert.equal(calls.length, 3, 'and that is not repeated');
});

test('a group without hook commands is reset once (a menu left over from before a restart), then left alone', async () => {
  const chatId = -1007770102;
  const { api, calls } = fakeApi();
  await syncGroupMenu(api, chatId);
  await syncGroupMenu(api, chatId);
  assert.deepEqual(calls, [{ method: 'delete', chat: chatId }]);
});

test('a failed call is tried again on the next sync', async () => {
  const chatId = -1007770103;
  hooks.saveHook(chatId, { name: 'mon', file: 'mon.sh', description: 'status', createdBy: 'Parvez', commands: [{ command: 'mon', description: 'Machine status' }] });
  let fail = true;
  let sets = 0;
  const api = {
    setMyCommands: async () => {
      sets += 1;
      if (fail) throw new Error('Too Many Requests');
      return true;
    },
    deleteMyCommands: async () => true,
  } as never;
  await syncGroupMenu(api, chatId);
  fail = false;
  await syncGroupMenu(api, chatId);
  assert.equal(sets, 2);
});

test('a hook can take over /usage (a read-only report) but never commands that change things', () => {
  const chatId = -1007770102;
  assert.equal(hooks.hookTakingOverCommand(chatId, 'usage'), undefined);
  hooks.saveHook(chatId, {
    name: 'usage_png',
    file: 'usage_png.py',
    description: 'usage as a PNG',
    createdBy: 'Parvez',
    commands: [
      { command: 'usage', description: 'Usage chart' },
      { command: 'deploy', description: 'not allowed to take this over' },
    ],
  });
  assert.equal(hooks.hookTakingOverCommand(chatId, 'usage')?.name, 'usage_png');
  assert.equal(hooks.hookTakingOverCommand(chatId, 'deploy'), undefined);
  hooks.setHookEnabled(chatId, 'usage_png', false);
  assert.equal(hooks.hookTakingOverCommand(chatId, 'usage'), undefined);
});
