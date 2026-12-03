import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aircon-test-'));
process.env.CLAUDEGRAM_ENV_PATH = path.join(dataDir, 'no-such.env');
process.env.TELEGRAM_BOT_TOKEN = 'test-token';
process.env.DATA_DIR = dataDir;
process.env.SECRETARY_AIRCON = 'true';
process.env.SECRETARY_TIMEZONE = 'Asia/Singapore';

const aircon = await import('../src/secretary/aircon.js');
const chat = await import('../src/secretary/aircon-chat.js');
const personal = await import('../src/secretary/personal.js');
const secrets = await import('../src/secretary/secrets.js');
const { buildSecretaryOptions } = await import('../src/secretary/agent.js');
const { RunTrace } = await import('../src/secretary/run-trace.js');

aircon.timing.settleMs = 0;
aircon.timing.gapMs = 0;

const ALICE = 1001;
const BOB = 1002;
const CAROL = 1003; // never links anything

/** A stand-in for the aircon service: one unit per session token. */
interface Unit {
  power: boolean;
  setpoint: number;
  fanstep: string | null;
  flap: string | null;
  comm_stat: boolean;
  maintenance_mode: boolean;
  /** When set, the service accepts commands but the unit never shows them. */
  stuck?: boolean;
}
const units = new Map<string, Unit>();
const calls: Array<{ method: string; route: string; token?: string; body?: Record<string, unknown> }> = [];
const freshUnit = (): Unit => ({ power: false, setpoint: 25, fanstep: 'A', flap: 'N', comm_stat: true, maintenance_mode: false });

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  assert.equal(url.origin, 'https://apintu-prod.daikinpayu.com', 'requests only ever go to the aircon service');
  const headers = (init?.headers ?? {}) as Record<string, string>;
  const token = headers.Authorization?.replace(/^Bearer /, '');
  const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
  const route = url.pathname.slice(1) + url.search;
  calls.push({ method: init?.method ?? 'GET', route, token, body });
  assert.equal(headers['User-Agent'], 'Dart/3.0 (dart:io)');
  const reply = (data: unknown, status = 200, message = 'ok', extra: Record<string, unknown> = {}) =>
    new Response(JSON.stringify({ meta: { status, message, ...extra }, data }), { status: status === 200 ? 200 : status });

  if (route === 'auth/ad/verify') {
    if (body?.email === 'nobody@e.ntu.edu.sg') return reply(null, 404, 'not found');
    return reply({ ad_status: body?.email !== 'staff@example.com', login_url: 'https://login.example.edu/adfs/ls/?x=1' });
  }
  if (route === 'auth/ad/callback') {
    if (body?.hash !== 'good-code') return reply(null, 400, 'invalid hash');
    units.set('session-from-sso', freshUnit());
    return reply({ token: 'session-from-sso' });
  }
  const unit = token ? units.get(token) : undefined;
  if (!unit) return reply(null, 401, 'Unauthenticated');
  if (route === 'me') {
    return reply({ balance: '12.50', aircon: { room_name: `Room of ${token}`, hall: { hall_name: 'Hall 2' }, mode: 'cool', current_temperature: 28, ...unit, stuck: undefined } });
  }
  if (route === 'v2/ac/control') {
    if (!unit.stuck) {
      if (body?.power !== undefined) unit.power = body.power === '1';
      if (body?.setpoint !== undefined) unit.setpoint = Number(body.setpoint);
      if (body?.fanstep !== undefined) unit.fanstep = String(body.fanstep);
      if (body?.flap !== undefined) unit.flap = String(body.flap);
    }
    return reply(null, 200, 'Command sent');
  }
  if (route.startsWith('usage/history')) {
    return reply([{ starttime: '2026-12-01 22:00', endtime: '2026-12-02 06:00', duration: 480, amount: '3.12', rate: 0.0065, aircon_name: 'A1' }], 200, 'ok', { rowCount: 1 });
  }
  if (route === 'auth/logout') {
    units.delete(token!);
    return reply(null);
  }
  return reply([], 200, 'ok', { rowCount: 0 });
}) as typeof fetch;

after(() => {
  globalThis.fetch = realFetch;
  chat.stopAirconTimers();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

beforeEach(() => {
  aircon.resetAirconState();
  fs.rmSync(path.join(dataDir, 'aircon-timers.json'), { force: true });
  calls.length = 0;
  units.clear();
  units.set('alice-token', freshUnit());
  units.set('bob-token', freshUnit());
  personal.setPersonalAccount(ALICE, 'aircon', 'alice-token');
  personal.setPersonalAccount(BOB, 'aircon', 'bob-token');
});

const group = { chatId: -1007770001, title: 'Hall friends', enabled: true, enabledAt: new Date().toISOString(), enabledBy: 1, sandboxUid: 20001 };
const inGroup = { chatId: group.chatId, private: false };
const controls = () => calls.filter((c) => c.route === 'v2/ac/control');

test('a personal account is kept per Telegram id and is not a group secret', () => {
  assert.equal(personal.personalAccount(ALICE, 'aircon')?.token, 'alice-token');
  assert.equal(personal.personalAccount(BOB, 'aircon')?.token, 'bob-token');
  assert.equal(personal.personalAccount(CAROL, 'aircon'), undefined);
  assert.equal(personal.personalAccount(undefined, 'aircon'), undefined);
  assert.equal(personal.personalAccount(-5, 'aircon'), undefined);
  // Nothing of it reaches the environment a group's machine gets.
  assert.deepEqual(secrets.secretEnv(group.chatId), {});
  assert.equal(JSON.stringify(secrets.secretEnv(group.chatId)).includes('alice-token'), false);
  assert.throws(() => personal.setPersonalAccount(ALICE, 'aircon', 'has a space'), /token/);
  assert.equal(aircon.hasAircon(ALICE), true);
  assert.equal(aircon.hasAircon(CAROL), false);
});

test('/aircon acts on the unit of whoever sent it, and on nobody else\'s', async () => {
  const reply = await chat.airconReply({ id: ALICE, name: 'Alice' }, inGroup, 'on 24 fan high');
  assert.match(reply, /✅ Aircon: power ON, setpoint 24°C, fan High\./);
  assert.match(reply, /• Power: ON/);
  assert.match(reply, /• Balance: SGD 12\.50/);
  assert.deepEqual(controls().map((c) => c.body), [{ power: '1' }, { setpoint: '24' }, { fanstep: 'H' }], 'one change per command, in order');
  assert.ok(calls.every((c) => c.token === 'alice-token'), "only Alice's own session was used");
  assert.equal(units.get('bob-token')!.power, false, "Bob's unit is untouched");

  // Someone who has not linked gets told how, and nothing is sent anywhere.
  calls.length = 0;
  assert.equal(await chat.airconReply({ id: CAROL, name: 'Carol' }, inGroup, 'off'), aircon.HOW_TO_LINK);
  assert.equal(calls.length, 0);
});

test('it looks first: only what differs is sent, and an offline or unsupported unit gets nothing', async () => {
  units.get('alice-token')!.power = true;
  units.get('alice-token')!.setpoint = 24;
  let reply = await chat.airconReply({ id: ALICE, name: 'Alice' }, inGroup, 'on 24');
  assert.match(reply, /Already as asked: power ON, setpoint 24°C \(nothing was sent\)/);
  assert.equal(controls().length, 0);

  units.get('alice-token')!.comm_stat = false;
  reply = await chat.airconReply({ id: ALICE, name: 'Alice' }, inGroup, 'off');
  assert.match(reply, /offline/);
  assert.equal(controls().length, 0);

  units.get('alice-token')!.comm_stat = true;
  units.get('alice-token')!.maintenance_mode = true;
  assert.match(await chat.airconReply({ id: ALICE, name: 'Alice' }, inGroup, 'off'), /maintenance/);

  units.get('alice-token')!.maintenance_mode = false;
  units.get('alice-token')!.fanstep = null;
  assert.match(await chat.airconReply({ id: ALICE, name: 'Alice' }, inGroup, 'fan low'), /does not report a fan speed/);
  assert.equal(controls().length, 0);
});

test('an accepted command is not reported as done until the unit shows it', async () => {
  units.get('alice-token')!.stuck = true;
  const reply = await chat.airconReply({ id: ALICE, name: 'Alice' }, inGroup, 'on');
  assert.match(reply, /⚠️ The service accepted: power ON\. But the unit does not show it yet \(power still shows OFF\)/);
  assert.doesNotMatch(reply, /✅/);
});

test('a compressor is not switched on and off over and over', async () => {
  for (const word of ['on', 'off', 'on', 'off']) assert.match(await chat.airconReply({ id: ALICE, name: 'Alice' }, inGroup, word), /✅/);
  const fifth = await chat.airconReply({ id: ALICE, name: 'Alice' }, inGroup, 'on');
  assert.match(fifth, /4 times in the last 15 minutes/);
  assert.equal(controls().length, 4);
  // The limit is per person.
  assert.match(await chat.airconReply({ id: BOB, name: 'Bob' }, inGroup, 'on'), /✅/);
});

test('an expired login says so and how to link again', async () => {
  units.delete('alice-token');
  assert.match(await chat.airconReply({ id: ALICE, name: 'Alice' }, inGroup, ''), /no longer accepted.*\/aircon login/s);
});

test('the command is parsed strictly', () => {
  const p = aircon.parseAirconCommand;
  assert.deepEqual(p(''), { kind: 'status' });
  assert.deepEqual(p('24'), { kind: 'set', changes: { temperature: 24 } });
  assert.deepEqual(p('ON 23°C Fan AUTO swing off'), { kind: 'set', changes: { power: 'on', temperature: 23, fan: 'A', swing: 'off' } });
  assert.deepEqual(p('off in 2h'), { kind: 'set', changes: { power: 'off' }, afterMinutes: 120 });
  assert.deepEqual(p('off in 1h30m'), { kind: 'set', changes: { power: 'off' }, afterMinutes: 90 });
  assert.deepEqual(p('off in 90 min'), { kind: 'set', changes: { power: 'off' }, afterMinutes: 90 });
  assert.deepEqual(p('off in 45'), { kind: 'set', changes: { power: 'off' }, afterMinutes: 45 });
  assert.deepEqual(p('on in 2h 24'), { kind: 'set', changes: { power: 'on', temperature: 24 }, afterMinutes: 120 });
  assert.deepEqual(p('on 24 at 6:30pm'), { kind: 'set', changes: { power: 'on', temperature: 24 }, at: { hour: 18, minute: 30 } });
  assert.deepEqual(p('usage 5'), { kind: 'usage', limit: 5 });
  assert.deepEqual(p('login E1234567@e.ntu.edu.sg'), { kind: 'login', email: 'E1234567@e.ntu.edu.sg' });
  assert.deepEqual(p('token AbC.dEf'), { kind: 'token', token: 'AbC.dEf' });
  for (const bad of ['15', '31', 'on off', 'fan turbo', 'swing maybe', 'powerful', 'in 2h', 'off in 30h', 'off at 25:00', 'off in 1h at 9pm']) {
    assert.equal(p(bad).kind, 'error', bad);
  }
});

test('"at 18:30" means the next time the clock shows it', () => {
  const now = new Date('2026-12-03T09:00:00Z'); // 17:00 in Singapore
  assert.equal(aircon.minutesUntil({ hour: 18, minute: 30 }, now, 'Asia/Singapore'), 90);
  assert.equal(aircon.minutesUntil({ hour: 8, minute: 0 }, now, 'Asia/Singapore'), 15 * 60);
  assert.equal(aircon.minutesUntil({ hour: 17, minute: 0 }, now, 'Asia/Singapore'), 24 * 60);
});

test('a card is answered only by the person it was made for', () => {
  const pending = aircon.requestConfirmation({ userId: ALICE, who: 'Alice', chatId: group.chatId, changes: { power: 'on' } });
  assert.match(aircon.describePending(pending), /Alice's aircon: turn ON\?\nOnly Alice can confirm/);
  const byBob = aircon.answerConfirmation(pending.id, BOB);
  assert.deepEqual(byBob, { kind: 'refused', why: 'Only Alice can confirm a change to their own aircon.' });
  const byAlice = aircon.answerConfirmation(pending.id, ALICE);
  assert.equal(byAlice.kind, 'ok');
  assert.equal(aircon.answerConfirmation(pending.id, ALICE).kind, 'refused', 'a card works once');

  const old = aircon.requestConfirmation({ userId: ALICE, who: 'Alice', chatId: group.chatId, changes: { power: 'off' } }, Date.now() - 11 * 60_000);
  assert.equal(aircon.answerConfirmation(old.id, ALICE).kind, 'refused', 'and not after 10 minutes');
});

function toolsFor(run: Partial<Parameters<typeof chat.airconTools>[0]> & { userId: number }) {
  const cards: Array<{ userId: number; changes: unknown; afterMinutes?: number }> = [];
  const tools = chat.airconTools({
    who: 'Alice Tan (@alice)',
    chatId: group.chatId,
    joinedByOthers: () => false,
    showCard: async (pending) => void cards.push(pending),
    ...run,
  });
  const call = async (name: string, args: Record<string, unknown>) => {
    const t = tools.find((x) => x.name === name)!;
    const result = (await t.handler(args as never, {})) as { content: Array<{ text: string }>; isError?: boolean };
    return { text: result.content[0].text, isError: result.isError === true };
  };
  return { call, cards };
}

test('asked in words: at once only when the person\'s own message names the aircon', async () => {
  const own = toolsFor({ userId: ALICE, ownWords: 'turn on my aircon, 24 please' });
  const done = await own.call('aircon_set', { power: 'on', temperature: 24 });
  assert.match(done.text, /✅ Aircon: power ON, setpoint 24°C/);
  assert.equal(own.cards.length, 0);
  assert.ok(calls.every((c) => c.token === 'alice-token'));
});

test('asked in words: anything else only posts a card for the person to tap', async () => {
  const cases: Array<[string, Partial<Parameters<typeof chat.airconTools>[0]>]> = [
    ['their message was about something else', { ownWords: 'summarise what Bob said today' }],
    ['no typed message of their own (resumed run)', { ownWords: undefined }],
    ["someone else's message joined the run", { ownWords: 'turn on my aircon', joinedByOthers: () => true }],
  ];
  for (const [why, run] of cases) {
    calls.length = 0;
    const t = toolsFor({ userId: ALICE, ...run });
    const result = await t.call('aircon_set', { power: 'on' });
    assert.match(result.text, /Nothing has changed yet\. A card is posted/, why);
    assert.equal(t.cards.length, 1, why);
    assert.equal(t.cards[0].userId, ALICE);
    assert.equal(calls.length, 0, `${why}: nothing was sent to the service`);
    assert.equal(units.get('alice-token')!.power, false);
  }
  // Without a way to post a card, nothing happens at all.
  const none = toolsFor({ userId: ALICE, ownWords: 'what is for lunch', showCard: undefined });
  assert.equal((await none.call('aircon_set', { power: 'on' })).isError, true);
  assert.equal(units.get('alice-token')!.power, false);
});

test('the tools reach only the asker: there is no way to name another person', async () => {
  const bob = toolsFor({ userId: BOB, who: 'Bob', ownWords: "turn off Alice's aircon" });
  units.get('alice-token')!.power = true;
  units.get('bob-token')!.power = true;
  await bob.call('aircon_set', { power: 'off' });
  assert.equal(units.get('alice-token')!.power, true, "Alice's stays on");
  assert.equal(units.get('bob-token')!.power, false, 'Bob switched off his own');
  assert.ok(calls.every((c) => c.token === 'bob-token'));

  const carol = toolsFor({ userId: CAROL, who: 'Carol', ownWords: 'aircon status' });
  assert.equal((await carol.call('aircon', { show: 'status' })).text, aircon.HOW_TO_LINK);
  assert.match((await toolsFor({ userId: ALICE }).call('aircon', { show: 'usage' })).text, /Usage sessions \(1 in all\).*cost 3\.12/s);
});

test('only a direct question gets the aircon tools: never a schedule, a job or a hook', () => {
  const names = (extra: Record<string, unknown>) =>
    (buildSecretaryOptions({ group, question: 'q', asker: 'Alice', botName: 'S', trace: new RunTrace(), ...extra } as never, new AbortController(), []).allowedTools ?? []).filter((n) =>
      n.includes('aircon'),
    );
  assert.deepEqual(names({ askerId: ALICE }), ['mcp__secretary__aircon', 'mcp__secretary__aircon_set']);
  assert.deepEqual(names({ askerId: ALICE, scheduled: true }), []);
  assert.deepEqual(names({ askerId: ALICE, background: true }), []);
  assert.deepEqual(names({}), [], 'a hook run or a scheduled task has no asker id');
});

test('timers: one change, once, for the person who set it', async () => {
  const now = Date.now();
  assert.match(await chat.airconReply({ id: ALICE, name: 'Alice' }, inGroup, 'off in 2h'), /⏰ Timer [0-9a-f]{4}: turn OFF at \d\d:\d\d \(in 2 h\)/);
  assert.equal(aircon.listTimers(ALICE).length, 1);
  assert.equal(aircon.listTimers(BOB).length, 0);
  assert.equal(controls().length, 0, 'nothing is sent when a timer is set');
  // Kept on disk, so a restart does not lose it.
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'aircon-timers.json'), 'utf8')).length, 1);

  assert.deepEqual(aircon.takeDueTimers(now + 60 * 60_000), [], 'not due yet');
  const due = aircon.takeDueTimers(now + 121 * 60_000);
  assert.equal(due.length, 1);
  assert.equal(due[0].late, false);
  assert.equal(due[0].timer.userId, ALICE);
  assert.equal(aircon.listTimers(ALICE).length, 0, 'taken once');

  aircon.addTimer({ userId: ALICE, who: 'Alice', chatId: group.chatId, changes: { power: 'off' } }, 10, now);
  assert.equal(aircon.takeDueTimers(now + 40 * 60_000)[0].late, true, 'too late after a long outage: not carried out');

  // Bob cannot cancel Alice's timer; she can.
  const timer = aircon.addTimer({ userId: ALICE, who: 'Alice', chatId: group.chatId, changes: { power: 'off' } }, 10, now);
  assert.equal(aircon.cancelTimers(BOB, timer.id), 0);
  assert.equal(aircon.cancelTimers(BOB, 'all'), 0);
  assert.equal(aircon.cancelTimers(ALICE, timer.id), 1);

  for (let i = 0; i < 5; i++) aircon.addTimer({ userId: ALICE, who: 'Alice', chatId: group.chatId, changes: { power: 'off' } }, 10 + i, now);
  assert.throws(() => aircon.addTimer({ userId: ALICE, who: 'Alice', chatId: group.chatId, changes: { power: 'off' } }, 30, now), /already have 5/);
  assert.throws(() => aircon.addTimer({ userId: CAROL, who: 'Carol', chatId: group.chatId, changes: { power: 'off' } }, 30, now));
});

test('linking: NTU sign-in in the browser, then the address it ends on', async () => {
  const dm = { chatId: CAROL, private: true };
  const started = await chat.airconReply({ id: CAROL, name: 'Carol' }, dm, 'login E0000001@e.ntu.edu.sg');
  assert.match(started, /https:\/\/login\.example\.edu\/adfs\/ls\/\?x=1/);
  assert.match(started, /your password stays in your browser/);
  assert.equal(aircon.hasAircon(CAROL), false);

  await assert.rejects(aircon.finishLogin(CAROL, 'https://evil.example/adfs/saml/redirect/good-code'), /not the address I need/);
  await assert.rejects(aircon.finishLogin(CAROL, `${aircon.SAML_PREFIX}wrong-code`));
  assert.equal(aircon.hasAircon(CAROL), false);

  const status = await aircon.finishLogin(CAROL, `${aircon.SAML_PREFIX}good-code`);
  assert.equal(status.hall, 'Hall 2');
  assert.equal(personal.personalAccount(CAROL, 'aircon')?.token, 'session-from-sso');
  assert.deepEqual(calls.filter((c) => c.route === 'auth/ad/callback').at(-1)?.body, { hash: 'good-code', fcm_token: '' });

  assert.match(await chat.airconReply({ id: CAROL, name: 'Carol' }, dm, 'login nobody@e.ntu.edu.sg'), /not registered/);
  assert.match(await chat.airconReply({ id: CAROL, name: 'Carol' }, dm, 'login staff@example.com'), /do not take passwords in a chat/);

  // A token that does not work is not kept.
  assert.match(await chat.airconReply({ id: BOB, name: 'Bob' }, { chatId: BOB, private: true }, 'token made-up'), /no longer accepted|Not done/);
  assert.equal(personal.personalAccount(BOB, 'aircon')?.token, 'bob-token');

  // Unlinking forgets it here; logging out also ends the session at the service.
  assert.match(await chat.airconReply({ id: CAROL, name: 'Carol' }, dm, 'logout'), /unlinked here and logged out/);
  assert.equal(aircon.hasAircon(CAROL), false);
  assert.equal(units.has('session-from-sso'), false);
  personal.removePersonalAccount(CAROL, 'aircon');
});

test('a login never belongs in the group', async () => {
  assert.equal(chat.carriesAirconLogin('/aircon login E0000001@e.ntu.edu.sg', 'thebot'), true);
  assert.equal(chat.carriesAirconLogin('/aircon@thebot token abc', 'thebot'), true);
  assert.equal(chat.carriesAirconLogin(`here ${aircon.SAML_PREFIX}abc`, 'thebot'), true);
  assert.equal(chat.carriesAirconLogin('/aircon on', 'thebot'), false);
  assert.equal(chat.carriesAirconLogin('/aircon@otherbot login x@y.zz', 'thebot'), false);
  assert.equal(chat.carriesAirconLogin('what is the aircon login page?', 'thebot'), false);
  // Even if it slipped through, the command itself refuses outside a private chat.
  assert.equal(await chat.airconReply({ id: CAROL, name: 'Carol' }, inGroup, 'token abc'), chat.AIRCON_LOGIN_IN_GROUP);
  assert.equal(aircon.hasAircon(CAROL), false);
});

test('what counts as naming the aircon', () => {
  for (const yes of ['turn on my aircon', 'Air con off pls', 'air-con 24', 'nyalain AC dong', 'a/c on', 'set the aircond to 23']) assert.equal(aircon.mentionsAircon(yes), true, yes);
  for (const no of ['summarise today', 'what did Bob say about the fan', 'back in action', 'access the file', undefined, '']) assert.equal(aircon.mentionsAircon(no), false, String(no));
});
