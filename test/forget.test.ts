import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forget-test-'));
process.env.CLAUDEGRAM_ENV_PATH = path.join(dataDir, 'no-such.env');
process.env.TELEGRAM_BOT_TOKEN = 'test-token';
process.env.DATA_DIR = dataDir;

const t = await import('../src/secretary/transcript.js');

test('a deleted message leaves the record: its lines and edits become a marker, its media entry goes', () => {
  const chatId = -100777;
  const dir = path.join(t.groupDir(chatId), 'transcript');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, '2026-12-02.txt'),
    '[2026-12-02 10:00] [#🤖 Sekre] Ann (@ann) [msg 10]: secret plan\n' +
      '[2026-12-02 10:01] [#🤖 Sekre] Bob (@bob) [msg 11, reply to msg 10 by Ann]: ok\n',
  );
  fs.writeFileSync(
    path.join(dir, '2026-12-03.txt'),
    '[2026-12-03 09:00] [#🤖 Sekre] Ann (@ann) [msg 10, reply to msg 9 by Bob, EDITED]: secret plan v2\n' +
      '[2026-12-03 09:01] * msg 10 from Ann was removed by the hook "x"\n' +
      '[2026-12-03 09:02] Cat (@cat) [msg 100]: unrelated [msg 10] text\n',
  );
  t.recordMedia(chatId, { msg: 10, fileId: 'a', mediaType: 'image/jpeg' });
  t.recordMedia(chatId, { msg: 11, fileId: 'b', mediaType: 'image/jpeg' });

  assert.equal(t.forgetMessages(chatId, [10], 'deleted in Telegram'), 2);
  assert.equal(
    fs.readFileSync(path.join(dir, '2026-12-02.txt'), 'utf8'),
    '[2026-12-02 10:00] [#🤖 Sekre] * msg 10 was deleted\n[2026-12-02 10:01] [#🤖 Sekre] Bob (@bob) [msg 11, reply to msg 10 by Ann]: ok\n',
  );
  const day2 = fs.readFileSync(path.join(dir, '2026-12-03.txt'), 'utf8');
  assert.ok(day2.startsWith('[2026-12-03 09:00] [#🤖 Sekre] * msg 10 was deleted\n'));
  assert.ok(day2.includes('Cat (@cat) [msg 100]: unrelated [msg 10] text'), 'another message mentioning it stays');
  assert.ok(!day2.includes('secret plan'));
  const media = fs.readFileSync(path.join(t.groupDir(chatId), 'media.jsonl'), 'utf8');
  assert.ok(!media.includes('"msg":10') && media.includes('"msg":11'));
  assert.match(fs.readFileSync(path.join(t.groupDir(chatId), 'deleted.jsonl'), 'utf8'), /"msg":10,.*"by":"deleted in Telegram"/);
  assert.equal(t.forgetMessages(chatId, [10], 'again'), 0, 'idempotent');
  assert.equal(t.forgetMessages(chatId, [], 'none'), 0);
});

test('/forget filters pick the right messages, and a forgotten message loses its quotes in replies', () => {
  const chatId = -100778;
  const dir = path.join(t.groupDir(chatId), 'transcript');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, '2026-12-03.txt'),
    [
      '[2026-12-03 10:00] [#Parvez] Ann (@ann) [msg 1]: Secret code 1234',
      '[2026-12-03 10:01] [#Parvez] Bob (@bob) [msg 2]: hello',
      '[2026-12-03 10:02] Ann (@ann) [msg 3]: in general',
      '[2026-12-03 10:03] [#Parvez] Cat (@cat) [msg 4, reply to msg 1 by Ann]: (quoting "Secret code") lol',
      '[2026-12-03 10:04] [#Parvez] Ann (@ann) [msg 1, EDITED]: secret code 9999',
      '[2026-12-03 10:05] * msg 9 was deleted',
      '',
    ].join('\n'),
  );
  const ids = (f: Parameters<typeof t.pickMessages>[1]) => t.pickMessages(chatId, f).map((m) => m.id);
  assert.deepEqual(ids({ word: 'SECRET' }), [1, 4], 'the latest edit counts, and quotes are text too');
  assert.deepEqual(ids({ author: '@ann' }), [1, 3]);
  assert.deepEqual(ids({ author: '@an' }), [], 'a username matches whole');
  assert.deepEqual(ids({ last: 2, topic: 'Parvez' }), [2, 4]);
  assert.deepEqual(ids({ last: 10, topic: '' }), [3], 'General has no topic tag');
  assert.deepEqual(ids({ regex: /\d{4}/i, except: [4] }), [1]);
  assert.equal(t.recordedMessages(chatId).find((m) => m.id === 1)?.text, 'secret code 9999');

  t.forgetMessages(chatId, [1], 'test');
  const text = fs.readFileSync(path.join(dir, '2026-12-03.txt'), 'utf8');
  assert.ok(!/secret/i.test(text));
  assert.ok(text.includes('[msg 4, reply to msg 1 by Ann]: (quote removed) lol'));
});
