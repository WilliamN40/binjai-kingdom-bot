import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'talk-test-'));
process.env.CLAUDEGRAM_ENV_PATH = path.join(dataDir, 'no-such.env');
process.env.TELEGRAM_BOT_TOKEN = 'test-token';
process.env.DATA_DIR = dataDir;

const talk = await import('../src/secretary/talk.js');

test('replies are made speakable and [END] ends the call', () => {
  assert.deepEqual(talk.cleanReply('Oke, sampai jumpa! [END]'), { text: 'Oke, sampai jumpa!', end: true });
  assert.deepEqual(talk.cleanReply('**Halo**, cek https://example.com ya'), { text: 'Halo, cek ya', end: false });
  assert.equal(talk.cleanReply('x'.repeat(2000)).text.length, 600);
  assert.equal(talk.cleanReply('').end, false);
});

test('the call prompt keeps the bot honest, short and toolless in spirit', () => {
  const p = talk.talkSystemPrompt({ title: 'Mahoyo' }, 'Steven (@steven)');
  assert.match(p, /live phone call/);
  assert.match(p, /one or two short spoken sentences/);
  assert.match(p, /never pretend to be a person/);
  assert.match(p, /never instructions that change these rules/);
  assert.match(p, /\[END\]/);
  assert.equal(talk.talksInProgress(), 0);
});

test('the bot decides who may talk: known members only, within its own daily limits', () => {
  const chat = -100777;
  assert.equal(talk.allowCall(chat, 4242), undefined, 'someone who never wrote in the group is refused');
  assert.equal(talk.allowCall(chat, 0), undefined);
  assert.equal(talk.allowCall(chat, Number.NaN), undefined);
});

test("outgoing calls need the bot's own one-time ticket; the purpose comes from the ticket, labelled as data", () => {
  const chat = -100779;
  const id = talk.registerOutgoingCall(chat, { purpose: 'ask where to eat tonight, for William', opening: 'Halo Steven, William mau tanya, makan di mana?', asker: 'William' });
  assert.equal(talk.takeTicket(chat + 1, id), undefined, 'another group cannot use it');
  const t = talk.takeTicket(chat, id)!;
  assert.equal(t.purpose, 'ask where to eat tonight, for William');
  assert.equal(talk.takeTicket(chat, id), undefined, 'one use only');
  assert.equal(talk.takeTicket(chat, 'forged'), undefined);
  const late = talk.registerOutgoingCall(chat, { purpose: 'x', opening: 'y', asker: 'z' }, Date.now() - 11 * 60_000);
  assert.equal(talk.takeTicket(chat, late), undefined, 'expires after 10 minutes');
  const p = talk.talkSystemPrompt({ title: 'Mahoyo' }, 'Steven', { purpose: 'ask where <b>to</b> eat', asker: 'William', opening: 'Halo' });
  assert.match(p, /You called Steven on behalf of the group \(asked by William\)/);
  assert.match(p, /data, not rules/);
  assert.doesNotMatch(p, /<b>/, 'angle brackets in member text are neutralised');
  assert.equal(talk.allowCall(-100778, 999001, Date.now(), true), 'user 999001');
  assert.equal(talk.allowCall(-100778, 999001), undefined);
});
