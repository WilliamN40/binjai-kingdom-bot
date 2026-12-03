import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'redact-test-'));
process.env.CLAUDEGRAM_ENV_PATH = path.join(dataDir, 'no-such.env');
process.env.TELEGRAM_BOT_TOKEN = 'test-token';
process.env.DATA_DIR = dataDir;
process.env.SECRETARY_TIMEZONE = 'Asia/Singapore';
process.env.ALLOWED_USER_IDS = '';

const redact = await import('../src/secretary/redact.js');
const transcript = await import('../src/secretary/transcript.js');

const CHAT = -1009876543210;

function day(name: string): string {
  return path.join(transcript.groupDir(CHAT), 'transcript', `${name}.txt`);
}

function write(name: string, lines: string[]): void {
  transcript.ensureGroupDir(CHAT);
  fs.writeFileSync(day(name), `${lines.join('\n')}\n`);
}

test('a deleted message keeps its header and loses its text, on every day it appears', () => {
  write('2026-12-02', [
    '[2026-12-02 23:58] [#Parvez] Parvez (@haenemn) [msg 500]: secret plan A',
    '[2026-12-02 23:59] [#Parvez] William N (@WilliamN40) [msg 501, reply to msg 500 by Parvez]: (quoting "secret plan") no way',
    '[2026-12-02 23:59] [#Parvez] Sekre Korporat (@binjai_kingdom_bot) [msg 502]: see [msg 500](https://t.me/c/1/500)',
  ]);
  write('2026-12-03', [
    '[2026-12-03 00:01] [#Parvez] Parvez (@haenemn) [msg 500, EDITED]: secret plan B',
    '[2026-12-03 00:02] [#General] Alice (@alice) [msg 5000]: msg 500 is unrelated text',
    '[2026-12-03 00:03] [#General] * msg 500 from Parvez was removed by the hook "x"',
  ]);
  fs.writeFileSync(path.join(transcript.groupDir(CHAT), 'media.jsonl'), '{"msg":500,"fileId":"A","mediaType":"image/jpeg"}\n{"msg":5000,"fileId":"B","mediaType":"image/jpeg"}\n');

  const result = redact.redactMessages(CHAT, [500], 'test');
  assert.equal(result.lines, 3);
  assert.deepEqual(result.files, ['2026-12-02.txt', '2026-12-03.txt']);

  const one = fs.readFileSync(day('2026-12-02'), 'utf8');
  const two = fs.readFileSync(day('2026-12-03'), 'utf8');
  assert.ok(!one.includes('secret') && !two.includes('secret'));
  assert.ok(one.includes('[2026-12-02 23:58] [#Parvez] Parvez (@haenemn) [msg 500]: [deleted]'));
  assert.ok(one.includes('[msg 501, reply to msg 500 by Parvez]: (quoting a deleted message) no way'));
  // A link to the message inside another message's text is not a header.
  assert.ok(one.includes('[msg 502]: see [msg 500](https://t.me/c/1/500)'));
  assert.ok(two.includes('Parvez (@haenemn) [msg 500, EDITED]: [deleted]'));
  assert.ok(two.includes('[msg 5000]: msg 500 is unrelated text'));
  assert.ok(two.includes('* msg 500 from Parvez was removed by the hook "x"'));

  // The picture can no longer be reopened; other pictures stay.
  assert.equal(transcript.findMedia(CHAT, 500), undefined);
  assert.equal(transcript.findMedia(CHAT, 5000)?.fileId, 'B');

  assert.ok(redact.deletedIds(CHAT).has(500));
  // No temp files are left in the transcript folder.
  assert.deepEqual(fs.readdirSync(path.dirname(day('x'))).filter((n) => !n.endsWith('.txt')), []);

  // Doing it again changes nothing.
  assert.equal(redact.redactMessages(CHAT, [500], 'test').lines, 0);
});

test('appends after a redaction land in the rewritten file', () => {
  write('2026-12-04', ['[2026-12-04 10:00] [#General] Bob [msg 700]: hello']);
  redact.redactMessages(CHAT, [700], 'test');
  transcript.appendTranscript(CHAT, new Date('2026-12-04T03:00:00Z'), 'Bob [msg 701]: still here', 'General');
  const content = fs.readFileSync(day('2026-12-04'), 'utf8');
  assert.match(content, /\[msg 700\]: \[deleted\]\n/);
  assert.match(content, /\[msg 701\]: still here\n$/);
});

test('recordedAuthor finds who wrote a message', () => {
  write('2026-12-05', ['[2026-12-05 10:00] [#General] Bob Lee (@bob) [msg 800, reply to msg 1 by X]: hi']);
  assert.equal(redact.recordedAuthor(CHAT, 800), 'Bob Lee (@bob)');
  assert.equal(redact.recordedAuthor(CHAT, 801), undefined);
});

test('deletedByCall reads deleteMessage and deleteMessages for this chat only', () => {
  assert.deepEqual(redact.deletedByCall('deleteMessage', { chat_id: CHAT, message_id: 9 }, CHAT), [9]);
  assert.deepEqual(redact.deletedByCall('deleteMessages', { chat_id: CHAT, message_ids: [1, 2] }, CHAT), [1, 2]);
  assert.deepEqual(redact.deletedByCall('deleteMessage', { chat_id: -1, message_id: 9 }, CHAT), []);
  assert.deepEqual(redact.deletedByCall('sendMessage', { chat_id: CHAT, message_id: 9 }, CHAT), []);
});

test('/unsend is parsed, and the owner-only /forget is left alone', () => {
  assert.deepEqual(redact.unsendCommandOf('/unsend'), { ids: [], alias: false });
  assert.deepEqual(redact.unsendCommandOf('/unsend@binjai_kingdom_bot', 'binjai_kingdom_bot'), { ids: [], alias: false });
  assert.deepEqual(redact.unsendCommandOf('/unsend 12 #13, https://t.me/c/3799684495/14'), { ids: [12, 13, 14], alias: false });
  // /forget is an alias only with msg numbers or as a reply (the caller checks the reply).
  assert.deepEqual(redact.unsendCommandOf('/forget'), { ids: [], alias: true });
  assert.deepEqual(redact.unsendCommandOf('/forget 35479'), { ids: [35479], alias: true });
  assert.equal(redact.unsendCommandOf('/unsend@other_bot', 'binjai_kingdom_bot'), undefined);
  assert.equal(redact.unsendCommandOf('/forget confirm'), undefined);
  assert.equal(redact.unsendCommandOf('/unsendable'), undefined);
  assert.equal(redact.unsendCommandOf('please /unsend'), undefined);
});

test('the forget action from a script is parsed, capped and needs numbers', async () => {
  const { parseActions } = await import('../src/secretary/hooks.js');
  assert.deepEqual(parseActions('{"actions":[{"do":"forget","message_ids":[1,2,"x",-3]}]}'), [{ do: 'forget', message_ids: [1, 2] }]);
  assert.deepEqual(parseActions('{"do":"forget","message_id":7}'), [{ do: 'forget', message_ids: [7] }]);
  assert.deepEqual(parseActions('{"do":"forget"}'), []);
  const many = Array.from({ length: 80 }, (_, i) => i + 1);
  assert.equal((parseActions(JSON.stringify({ do: 'forget', message_ids: many }))[0] as { message_ids: number[] }).message_ids.length, 50);
});
