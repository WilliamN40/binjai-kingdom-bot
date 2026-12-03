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
