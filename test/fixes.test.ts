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

test('a hook with a "when" filter starts only for messages that can concern it', () => {
  const chatId = -1006660004;
  const message = (text: string, topic: string | null = 'Parvez', from: Record<string, unknown> = { id: 7, username: 'Sean' }) =>
    ({ event: 'message', text, topic, from });

  const ian = hooks.saveHook(chatId, { name: 'ian_pic', file: 'ian_pic.py', description: 'd', createdBy: 'A', when: { keywords: ['Ian', ' iann '], topics: ['parvez'] } });
  assert.deepEqual(ian.when, { keywords: ['ian', 'iann'], topics: ['parvez'] }, 'cleaned: trimmed, lower case');
  assert.equal(hooks.hookWanted(ian, message('IAN lagi dong')), true);
  assert.equal(hooks.hookWanted(ian, message('makan dimana')), false, 'no keyword: not started');
  assert.equal(hooks.hookWanted(ian, message('ian', 'General')), false, 'right word, wrong topic');
  assert.equal(hooks.hookWanted(ian, message('ian', null)), false);
  assert.equal(hooks.hookWanted(ian, { event: 'callback', data: 'x' }), true, 'other events are not filtered');
  assert.match(hooks.describeHook(ian), /only when text has "ian" or "iann", in #parvez/);

  const dmark = hooks.saveHook(chatId, { name: 'dmark', file: 'dmark.py', description: 'd', createdBy: 'A', when: { from: ['@Dmark003', '999'] } });
  assert.equal(hooks.hookWanted(dmark, message('anything', 'General', { id: 5, username: 'dmark003' })), true, 'by username, any case, with or without @');
  assert.equal(hooks.hookWanted(dmark, message('anything', 'General', { id: 999, username: null })), true, 'or by id');
  assert.equal(hooks.hookWanted(dmark, message('anything', 'General', { id: 5, username: 'someone' })), false);

  const everything = hooks.saveHook(chatId, { name: 'all', file: 'all.py', description: 'd', createdBy: 'A' });
  assert.equal(everything.when, undefined);
  assert.equal(hooks.hookWanted(everything, message('whatever')), true, 'no filter: every message, as before');

  const kept = hooks.saveHook(chatId, { name: 'ian_pic', file: 'ian_pic.py', description: 'd2', createdBy: 'A' });
  assert.deepEqual(kept.when, { keywords: ['ian', 'iann'], topics: ['parvez'] }, 'saving without "when" keeps the filter');
  const cleared = hooks.saveHook(chatId, { name: 'ian_pic', file: 'ian_pic.py', description: 'd3', createdBy: 'A', when: null });
  assert.equal(cleared.when, undefined, 'null removes it');
  assert.throws(() => hooks.normalizeWhen({ keywords: Array.from({ length: 41 }, (_, i) => `k${i}`) }), /at most 40/);
});

test('a filter can be set on an existing hook without changing who made it', () => {
  const chatId = -1006660005;
  hooks.saveHook(chatId, { name: 'char_pic', file: 'char_pic.py', description: 'd', createdBy: 'Parvez (@haenemn)', createdById: 1098 });
  const filtered = hooks.setHookWhen(chatId, 'char_pic', { keywords: ['Levi', 'ciel'] })!;
  assert.deepEqual(filtered.when, { keywords: ['levi', 'ciel'] });
  assert.equal(filtered.createdBy, 'Parvez (@haenemn)');
  assert.equal(filtered.createdById, 1098, 'still Parvez\'s hook');
  assert.equal(hooks.setHookWhen(chatId, 'char_pic', null)!.when, undefined);
  assert.equal(hooks.setHookWhen(chatId, 'nope', null), undefined);
});

test('a script output meant as actions is never posted raw, even when no action is usable', () => {
  // As the BOMBANANA progress script printed it on 1 Dec: a photo from a hidden folder.
  const printed = '{"actions": [{"do": "photo", "file": ".tmp/bn_progress_sheet.jpg", "caption": "progress", "reply": false}]}';
  assert.equal(hooks.looksLikeActions(printed), true);
  assert.deepEqual(hooks.parseActions(printed), [], 'the .tmp file is refused (it holds things like cookies)');
  assert.equal(hooks.parseActions('{"actions": [{"do": "photo", "file": "bn_progress/sheet.jpg"}]}').length, 1, 'outside hidden folders it is fine');
  assert.equal(hooks.looksLikeActions('[{"do":"react","emoji":"👍"}]'), true);
  assert.equal(hooks.looksLikeActions('{"do":"pin"}'), true);
  assert.equal(hooks.looksLikeActions('Good morning! 3 tasks today.'), false, 'plain text is a message');
  assert.equal(hooks.looksLikeActions('{"temperature": 31}'), false, 'other JSON is posted as it is, as before');
  assert.equal(hooks.looksLikeActions('{"actions": broken'), false);
});
