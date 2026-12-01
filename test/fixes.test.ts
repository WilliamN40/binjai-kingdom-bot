import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fixes-test-'));
process.env.CLAUDEGRAM_ENV_PATH = path.join(dataDir, 'no-such.env');
process.env.TELEGRAM_BOT_TOKEN = 'test-token';
process.env.DATA_DIR = dataDir;
process.env.SECRETARY_TIMEZONE = 'Asia/Singapore';

const { abortMessage, TIME_LIMIT, workspaceImage } = await import('../src/secretary/agent.js');
const { plainFromMarkdownV2 } = await import('../src/secretary/group.js');
const transcript = await import('../src/secretary/transcript.js');
const hooks = await import('../src/secretary/hooks.js');

after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

test('a /stop is not reported as the time limit, and the time limit is', () => {
  const stopped = new AbortController();
  stopped.abort(); // what /stop does
  assert.equal(abortMessage(stopped.signal), 'Stopped.');
  assert.doesNotMatch(abortMessage(stopped.signal), /too long/, 'the group must not be told it hit a limit');

  const timedOut = new AbortController();
  timedOut.abort(TIME_LIMIT);
  assert.match(abortMessage(timedOut.signal), /took too long/);
});

test('a part of an answer whose markup Telegram rejects can be sent as readable plain text', () => {
  assert.equal(plainFromMarkdownV2('Done\\. 3\\-4 pics \\(new\\)\\!'), 'Done. 3-4 pics (new)!');
  assert.equal(plainFromMarkdownV2('a\\\\b and 1\\+1\\=2'), 'a\\b and 1+1=2');
  assert.equal(plainFromMarkdownV2('plain text'), 'plain text');
});

test('older notes are never dropped from the prompt without saying so', () => {
  const chatId = -1006660001;
  for (let i = 1; i <= 5; i++) transcript.appendNote(chatId, `short note ${i}`, 'Alice');
  assert.doesNotMatch(transcript.readNotes(chatId), /not shown/, 'everything fits: no notice');
  assert.match(transcript.readNotes(chatId), /^#1 /);

  for (let i = 6; i <= 60; i++) transcript.appendNote(chatId, `long note ${i} ${'x'.repeat(900)}`, 'Alice');
  const shown = transcript.readNotes(chatId);
  const notice = /^\(Notes #1 to #(\d+) are older and not shown here\. Read notes\.md/.exec(shown);
  assert.ok(notice, 'the prompt says older notes exist and where to read them');
  const firstShown = Number(/\n#(\d+) /.exec(shown)![1]);
  assert.equal(firstShown, Number(notice![1]) + 1, 'the notice names exactly the notes left out');
  assert.match(shown, /#60 /, 'the newest notes are the ones kept');
  assert.ok(shown.length > 20_000, 'far more than the old 8,000 characters fit now');
});

test('a hook answers for whoever saved it last, known by Telegram id', () => {
  const chatId = -1006660002;
  transcript.noteMember(chatId, { id: 111, name: 'Alice Tan', username: 'alice' }, new Date());
  transcript.noteMember(chatId, { id: 222, name: 'Bob' }, new Date());

  const hook = hooks.saveHook(chatId, { name: 'guard', file: 'guard.py', description: 'd', createdBy: 'Alice Tan (@alice)', createdById: 111 });
  assert.equal(hooks.hookMakerId(chatId, hook), 111);
  assert.equal(hooks.madeHook(hook, 111, 'someone else'), true, 'by id, whatever the display name says');
  assert.equal(hooks.madeHook(hook, 222, 'Alice Tan (@alice)'), false, 'copying a display name does not make it yours');
  assert.equal(hooks.madeHook(hook, undefined, 'Alice Tan (@alice)'), false);

  const resaved = hooks.saveHook(chatId, { name: 'guard', file: 'other.py', description: 'd2', createdBy: 'Bob', createdById: 222 });
  assert.equal(resaved.createdBy, 'Bob', 'saving over a hook makes the saver answer for it');
  assert.equal(hooks.hookMakerId(chatId, resaved), 222);
});

test('hooks saved before ids were kept are matched to a member by the @username in their label', () => {
  const chatId = -1006660003;
  transcript.noteMember(chatId, { id: 333, name: 'sean', username: 'seanwinst' }, new Date());
  transcript.noteMember(chatId, { id: 444, name: 'Dmark' }, new Date());
  const legacy = hooks.saveHook(chatId, { name: 'old', file: 'old.py', description: 'd', createdBy: 'sean (@seanwinst)' });
  assert.equal(legacy.createdById, undefined);
  assert.equal(hooks.hookMakerId(chatId, legacy), 333);
  assert.equal(hooks.madeHook(legacy, 333, 'sean (@seanwinst)'), true, 'falls back to the label for these');

  const byName = hooks.saveHook(chatId, { name: 'old2', file: 'old2.py', description: 'd', createdBy: 'Dmark' });
  assert.equal(hooks.hookMakerId(chatId, byName), 444);
  const unknown = hooks.saveHook(chatId, { name: 'old3', file: 'old3.py', description: 'd', createdBy: 'Nobody (@ghost_user)' });
  assert.equal(hooks.hookMakerId(chatId, unknown), undefined, 'an unknown maker has no rights');
});

test('a workspace file is shown to the model only if its bytes are a supported image of a sane size', () => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64)]);
  const image = workspaceImage(png, 'frames/001.png');
  assert.equal(image.mediaType, 'image/png');
  assert.equal(Buffer.from(image.data, 'base64').length, png.length);

  assert.throws(() => workspaceImage(Buffer.from('#!/bin/sh\necho hi\n'), 'evil.jpg'), /not a JPEG, PNG, GIF or WebP image/, 'the name does not decide');
  assert.throws(() => workspaceImage(Buffer.concat([png, Buffer.alloc(5_000_000)]), 'big.png'), /over the 4\.5 MB limit/);
});
