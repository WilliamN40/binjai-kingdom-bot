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

aircon.timing.pollMs = 0;
aircon.timing.confirmMs = 0;
aircon.timing.cardWaitMs = 0;

const ALICE = 1001;
const BOB = 1002;
const CAROL = 1003; // never links anything

/** A stand-in for the aircon service: one unit per session token. */
interface Unit {
  power: boolean;
  mode: string;
  setpoint: number;
  fanstep: string | null;
  flap: string | null;
  comm_stat: boolean;
  maintenance_mode: boolean;
  /** When set, the service accepts commands but the unit never shows them. */
  stuck?: boolean;
}
const units = new Map<string, Unit>();
const paired: Array<{ route: string; token: string; code: string }> = [];
// The PNG signature, then enough bytes to look like a picture.
const TINY_PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(120, 1)]);
const calls: Array<{ method: string; route: string; token?: string; body?: Record<string, unknown> }> = [];
const freshUnit = (): Unit => ({ power: false, mode: 'C', setpoint: 25, fanstep: 'A', flap: 'N', comm_stat: true, maintenance_mode: false });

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

  if (route === 'password/recovery') return reply(null, 200, 'sent');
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
  if (route === 'topup') {
    if (!['10', '20', '30', '40', '50'].includes(String(body?.amount))) {
      return reply(null, 422, 'Validation errors', { issues: [{ msg: 'Allowed input: 10,20,30,40,50' }] });
    }
    if (body?.type === 'PayNow') return reply({ qrcode: `data:image/png;base64,${TINY_PNG.toString('base64')}` }, 200, 'Successfully create topup transaction');
    return reply({ payment_url: 'https://apintu-prod.daikinpayu.com/payment/enets/abc123' }, 200, 'Successfully create topup transaction');
  }
  if (route === 'ac/pair' || route === 'ac/default') {
    if (!/^[A-Z]{3}-\d\d-\d\d-\d\d-\d\d$/.test(String(body?.code))) return reply(null, 500, `Aircon with code: ${body?.code} not found`);
    paired.push({ route, token: token!, code: String(body?.code) });
    return reply(null, 200, 'ok');
  }
  if (route === 'faq') return reply([{ question: '1.\tHow do I control the aircon?', answer: 'Use the app or the remote.' }]);
  if (route.startsWith('app-config/')) {
    const values: Record<string, unknown> = {
      payment_dominations: [{ amount: 10, enable: true }, { amount: 20, enable: true }],
      payment_types: [{ type_name: 'PayNow', enable: true }, { type_name: 'VisaMaster', enable: true }],
      wallet_balance_min: 0, temperature_allowed_min: 22, temperature_allowed_max: 26,
      walkthrough_url: 'https://example.invalid/manual.pdf', service_url: 'https://example.invalid/help', app_version: '1.0.0',
    };
    return reply({ value: values[route.slice('app-config/'.length)] });
  }
  if (route === 'me') {
    return reply({ balance: '12.50', aircon: { aircon_code: 'NYC-22-07-26-01', room: { room_name: token === 'bob-token' ? 'NYC-22-07-27' : 'NYC-22-07-26' }, hall: { hall_name: 'Hall 2' }, mode: 'cool', current_temperature: 28, ...unit, stuck: undefined } });
  }
  if (route === 'v2/ac/control') {
    if (body?.mode !== undefined && !['C', 'F', 'A', 'D'].includes(String(body.mode))) {
      return reply(null, 422, 'Validation errors', { issues: [{ msg: 'Only accept string, [C: Cool, F: Fan, A: Auto, D: Dehumidifier]' }] });
    }
    if (!unit.stuck) {
      if (body?.mode !== undefined && body.mode !== unit.mode) {
        unit.mode = String(body.mode);
        if (unit.mode === 'D') Object.assign(unit, { setpoint: 20, fanstep: 'A', flap: 'N' });
      }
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
  paired.length = 0;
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
  assert.deepEqual(controls().map((c) => c.body), [{ power: '1' }, { setpoint: '24', fanstep: 'H' }], 'power first, then the settings together');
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
  for (const bad of ['15', '18', '21', '31', 'mode heat', 'dry cool', 'on off', 'fan turbo', 'swing maybe', 'powerful', 'in 2h', 'off in 400d', 'off at 25:00', 'off daily', 'off at 6am every', 'off at 6am tomorrow sat', 'off in 2h daily at 6am', 'off in 1h at 9pm']) {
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
  assert.deepEqual(names({ askerId: ALICE }), ['mcp__secretary__aircon', 'mcp__secretary__aircon_set', 'mcp__secretary__aircon_account', 'mcp__secretary__aircon_task']);
  assert.deepEqual(names({ askerId: ALICE, scheduled: true }), []);
  assert.deepEqual(names({ askerId: ALICE, background: true }), []);
  assert.deepEqual(names({}), [], 'a hook run or a scheduled task has no asker id');
  // A scheduled task its creator gave their aircon to: it can act, but cannot hand the aircon on.
  assert.deepEqual(names({ scheduled: true, airconFor: ALICE }), ['mcp__secretary__aircon', 'mcp__secretary__aircon_set']);
  assert.deepEqual(names({ background: true, askerId: ALICE, airconFor: ALICE }), []);
});

test('timers: a change later, for the person who set it', async () => {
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

  aircon.addTimer({ userId: ALICE, who: 'Alice', chatId: group.chatId, changes: { power: 'off' } }, { afterMinutes: 10 }, now);
  assert.equal(aircon.takeDueTimers(now + 40 * 60_000)[0].late, true, 'too late after a long outage: not carried out');

  // Bob cannot cancel Alice's timer; she can.
  const timer = aircon.addTimer({ userId: ALICE, who: 'Alice', chatId: group.chatId, changes: { power: 'off' } }, { afterMinutes: 10 }, now);
  assert.equal(aircon.cancelTimers(BOB, timer.id), 0);
  assert.equal(aircon.cancelTimers(BOB, 'all'), 0);
  assert.equal(aircon.cancelTimers(ALICE, timer.id), 1);

  for (let i = 0; i < 30; i++) aircon.addTimer({ userId: ALICE, who: 'Alice', chatId: group.chatId, changes: { power: 'off' } }, { afterMinutes: 10 + i }, now);
  assert.throws(() => aircon.addTimer({ userId: ALICE, who: 'Alice', chatId: group.chatId, changes: { power: 'off' } }, { afterMinutes: 30 }, now), /already have 30/);
  assert.throws(() => aircon.addTimer({ userId: CAROL, who: 'Carol', chatId: group.chatId, changes: { power: 'off' } }, { afterMinutes: 30 }, now));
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

// ── The owner may set up anything for their own aircon ───────────────

test('timers can be days ahead or repeat, as the command says', () => {
  const p = aircon.parseAirconCommand;
  assert.deepEqual(p('off in 3d'), { kind: 'set', changes: { power: 'off' }, afterMinutes: 3 * 1440 });
  assert.deepEqual(p('off in 2 days 3h'), { kind: 'set', changes: { power: 'off' }, afterMinutes: 2 * 1440 + 180 });
  assert.deepEqual(p('off at 6am tomorrow'), { kind: 'set', changes: { power: 'off' }, at: { hour: 6, minute: 0 }, day: 'tomorrow' });
  assert.deepEqual(p('on at 7pm sat'), { kind: 'set', changes: { power: 'on' }, at: { hour: 19, minute: 0 }, day: 6 });
  assert.deepEqual(p('off at 6am daily'), { kind: 'set', changes: { power: 'off' }, at: { hour: 6, minute: 0 }, repeat: [0, 1, 2, 3, 4, 5, 6] });
  assert.deepEqual(p('off every day at 06:00'), { kind: 'set', changes: { power: 'off' }, at: { hour: 6, minute: 0 }, repeat: [0, 1, 2, 3, 4, 5, 6] });
  assert.deepEqual(p('on 24 at 18:00 weekdays'), { kind: 'set', changes: { power: 'on', temperature: 24 }, at: { hour: 18, minute: 0 }, repeat: [1, 2, 3, 4, 5] });
  assert.deepEqual(p('off at 9am every mon,wed,fri'), { kind: 'set', changes: { power: 'off' }, at: { hour: 9, minute: 0 }, repeat: [1, 3, 5] });
  assert.deepEqual(p('off at 9am every sat'), { kind: 'set', changes: { power: 'off' }, at: { hour: 9, minute: 0 }, repeat: [6] });
  assert.deepEqual(p('revoke ab12'), { kind: 'revoke', which: 'ab12' });

  const thu5pm = new Date('2026-12-03T09:00:00Z'); // Thursday 17:00 in Singapore
  const until = (text: string) => {
    const command = p(text);
    assert.equal(command.kind, 'set', text);
    return aircon.whenOf(command as never, thu5pm);
  };
  assert.deepEqual(until('off at 6am tomorrow'), { afterMinutes: 13 * 60 });
  assert.deepEqual(until('off at 6pm tomorrow'), { afterMinutes: 25 * 60 }, '"tomorrow" is never today');
  assert.deepEqual(until('on at 7pm sat'), { afterMinutes: 2 * 1440 + 120 });
  assert.deepEqual(until('on at 4pm thu'), { afterMinutes: 7 * 1440 - 60 }, 'a day that has passed this week means next week');
  assert.deepEqual(until('off at 6am daily'), { repeat: { days: [0, 1, 2, 3, 4, 5, 6], hour: 6, minute: 0 } });
  assert.equal(until('off'), undefined);
});

test('a repeating timer acts each time and stays until it is cancelled', async () => {
  const thu5pm = Date.parse('2026-12-03T09:00:00Z'); // Thursday 17:00 in Singapore
  const sixAm = { hour: 6, minute: 0 };
  assert.equal(aircon.nextOccurrence({ days: [0, 1, 2, 3, 4, 5, 6], ...sixAm }, thu5pm, 'Asia/Singapore'), Date.parse('2026-12-03T22:00:00Z'), 'Friday 06:00');
  assert.equal(aircon.nextOccurrence({ days: [1], ...sixAm }, thu5pm, 'Asia/Singapore'), Date.parse('2026-12-06T22:00:00Z'), 'Monday 06:00');
  assert.equal(aircon.nextOccurrence({ days: [4], hour: 17, minute: 0 }, thu5pm, 'Asia/Singapore'), Date.parse('2026-12-10T09:00:00Z'), 'not the minute it is set in');
  assert.equal(aircon.describeRepeat({ days: [1, 2, 3, 4, 5], ...sixAm }), 'on weekdays at 06:00');
  assert.equal(aircon.describeRepeat({ days: [3, 1], hour: 18, minute: 30 }), 'every Mon, Wed at 18:30');

  const timer = aircon.addTimer({ userId: ALICE, who: 'Alice', chatId: group.chatId, changes: { power: 'off' } }, { repeat: { days: [0, 1, 2, 3, 4, 5, 6], ...sixAm } }, thu5pm);
  assert.equal(timer.at, Date.parse('2026-12-03T22:00:00Z'));
  const first = aircon.takeDueTimers(Date.parse('2026-12-03T22:00:20Z'));
  assert.equal(first.length, 1);
  assert.equal(first[0].late, false);
  assert.equal(aircon.listTimers(ALICE).length, 1, 'still there');
  assert.equal(aircon.listTimers(ALICE)[0].at, Date.parse('2026-12-04T22:00:00Z'), 'moved on to the next morning');
  assert.deepEqual(aircon.takeDueTimers(Date.parse('2026-12-03T22:01:00Z')), [], 'once per time');
  // After a long outage it skips what it missed and carries on.
  const missed = aircon.takeDueTimers(Date.parse('2026-12-06T23:00:00Z'));
  assert.equal(missed.length, 1);
  assert.equal(missed[0].late, true);
  assert.equal(aircon.listTimers(ALICE)[0].at, Date.parse('2026-12-07T22:00:00Z'));
  assert.equal(aircon.cancelTimers(ALICE, timer.id), 1);

  assert.match(await chat.airconReply({ id: ALICE, name: 'Alice' }, inGroup, 'off at 6am weekdays'), /⏰ Timer [0-9a-f]{4}: turn OFF on weekdays at 06:00 \(next in .*each time it runs/);
  assert.match(await chat.airconReply({ id: ALICE, name: 'Alice' }, inGroup, 'timers'), /turn OFF on weekdays at 06:00/);
  assert.throws(() => aircon.addTimer({ userId: ALICE, who: 'Alice', chatId: group.chatId, changes: { power: 'off' } }, { repeat: { days: [], ...sixAm } }), /days of the week/);
});

test('asked in words: a repeat or a later time is set at once on their own request', async () => {
  const own = toolsFor({ userId: ALICE, ownWords: 'every weekday at 6am turn off my aircon' });
  const set = await own.call('aircon_set', { power: 'off', repeat_days: ['mon', 'tue', 'wed', 'thu', 'fri'], repeat_time: '06:00' });
  assert.match(set.text, /⏰ Timer [0-9a-f]{4}: turn OFF on weekdays at 06:00/);
  assert.deepEqual(aircon.listTimers(ALICE)[0].repeat, { days: [1, 2, 3, 4, 5], hour: 6, minute: 0 });
  assert.equal((await own.call('aircon_set', { power: 'off', after_minutes: 3 * 1440 })).isError, false);
  assert.equal((await own.call('aircon_set', { power: 'off', repeat_days: ['mon'] })).isError, true, 'a repeat needs its time');
  assert.equal(controls().length, 0);

  // Someone else's words cannot set one up: only a card for the owner.
  const other = toolsFor({ userId: ALICE, ownWords: 'what is for lunch' });
  await other.call('aircon_set', { power: 'on', repeat_days: ['sun'], repeat_time: '03:00' });
  assert.equal(other.cards.length, 1);
  assert.equal(aircon.listTimers(ALICE).length, 2, 'no third timer');
});

test('a reply to the bot\'s own aircon message counts as being about the aircon', async () => {
  const follow = toolsFor({ userId: ALICE, ownWords: 'pls turn on again', followsAircon: true });
  assert.match((await follow.call('aircon_set', { power: 'on' })).text, /✅ Aircon: power ON/);
  assert.equal(follow.cards.length, 0);
  // Not when someone else joined the run, and not without typed words of their own.
  const joined = toolsFor({ userId: ALICE, ownWords: 'and now off', followsAircon: true, joinedByOthers: () => true });
  await joined.call('aircon_set', { power: 'off' });
  assert.equal(joined.cards.length, 1);
  const resumed = toolsFor({ userId: ALICE, ownWords: undefined, followsAircon: true });
  await resumed.call('aircon_set', { power: 'off' });
  assert.equal(resumed.cards.length, 1);
  assert.equal(units.get('alice-token')!.power, true);
});

test('a scheduled task has an aircon only when its creator gave it theirs', async () => {
  const schedules = await import('../src/secretary/schedule.js');
  const chatId = group.chatId;
  const make = (text: string, by: number, who: string, kind: 'task' | 'message' = 'task') =>
    schedules.createSchedule(chatId, { kind, text, at: '2030-01-01T18:00', createdBy: who, createdById: by });
  const mine = make('At 6pm, if my room is above 28°C, turn my aircon on at 24.', ALICE, 'Alice');
  const bobs = make("Turn Alice's aircon off.", BOB, 'Bob');
  const reminder = make('aircon bill is due', ALICE, 'Alice', 'message');

  assert.equal(aircon.taskAirconUser(chatId, mine), undefined, 'nothing by default');
  assert.match(aircon.taskProblem(BOB, mine)!, /Only the person who set up/);
  assert.match(aircon.taskProblem(ALICE, reminder)!, /Only a scheduled task/);
  assert.match(aircon.taskProblem(CAROL, make('x', CAROL, 'Carol'))!, /not linked/);
  assert.throws(() => aircon.allowTask(BOB, 'Bob', chatId, mine));

  // Alice asks for it herself, naming the aircon: allowed at once.
  const alice = toolsFor({ userId: ALICE, ownWords: 'let that task use my aircon' });
  assert.match((await alice.call('aircon_task', { schedule_id: mine.id, allow: true })).text, /^Allowed: scheduled task/);
  assert.equal(aircon.taskAirconUser(chatId, mine), ALICE);
  // Bob cannot give Alice's task anything, and his own task only ever gets his own aircon.
  const bob = toolsFor({ userId: BOB, who: 'Bob', ownWords: 'give this task the aircon' });
  assert.equal((await bob.call('aircon_task', { schedule_id: mine.id, allow: true })).isError, true);
  await bob.call('aircon_task', { schedule_id: bobs.id, allow: true });
  assert.equal(aircon.taskAirconUser(chatId, bobs), BOB);

  // The permission is for exactly that task: the same id with other words, or another creator, has none.
  assert.equal(aircon.taskAirconUser(chatId, { ...mine, text: 'Turn the aircon on at 16 and leave it.' }), undefined);
  assert.equal(aircon.taskAirconUser(chatId, { ...mine, createdById: BOB }), undefined);
  assert.equal(aircon.taskAirconUser(chatId, { ...mine, createdAt: new Date(1).toISOString() }), undefined);

  // When it runs, it acts by itself on its creator's unit, with nobody there to tap.
  const run = toolsFor({ userId: aircon.taskAirconUser(chatId, mine)!, allowedTask: true, showCard: undefined });
  assert.match((await run.call('aircon_set', { power: 'on', temperature: 24 })).text, /✅ Aircon: power ON, setpoint 24°C/);
  assert.ok(controls().every((c) => c.token === 'alice-token'));
  await assert.rejects(run.call('aircon_task', { schedule_id: bobs.id, allow: true }), 'a task cannot hand the aircon on');

  // Without her own words about it, only a card; her tap is what allows it.
  aircon.revokeTasks(ALICE, 'all');
  const vague = toolsFor({ userId: ALICE, ownWords: 'do whatever Bob said above' });
  assert.match((await vague.call('aircon_task', { schedule_id: mine.id, allow: true })).text, /Nothing is allowed yet/);
  assert.equal(aircon.taskAirconUser(chatId, mine), undefined);
  assert.match(aircon.describePending(vague.cards[0] as never), /Let scheduled task \[[0-9a-f]{4}\] control Alice Tan's aircon by itself/);

  // Listed, revocable, and gone when she unlinks.
  aircon.allowTask(ALICE, 'Alice', chatId, mine);
  assert.match(await chat.airconReply({ id: ALICE, name: 'Alice' }, inGroup, 'timers'), /Scheduled tasks you let use your aircon.*if my room is above 28/s);
  assert.match(await chat.airconReply({ id: ALICE, name: 'Alice' }, inGroup, `revoke ${mine.id}`), /1 scheduled task can no longer/);
  aircon.allowTask(ALICE, 'Alice', chatId, mine);
  await aircon.unlink(ALICE, false);
  personal.setPersonalAccount(ALICE, 'aircon', 'alice-token');
  assert.equal(aircon.taskAirconUser(chatId, mine), undefined);
  for (const s of [mine, bobs, reminder]) schedules.cancelSchedule(chatId, s.id);
});

// ── Modes, and what only the remote can do ───────────────────────────

test('modes are parsed, and remote-only things are answered as such', () => {
  const p = aircon.parseAirconCommand;
  assert.deepEqual(p('dry'), { kind: 'set', changes: { mode: 'dry' } });
  assert.deepEqual(p('mode fan'), { kind: 'set', changes: { mode: 'fan' } });
  assert.deepEqual(p('fan only'), { kind: 'set', changes: { mode: 'fan' } });
  assert.deepEqual(p('auto'), { kind: 'set', changes: { mode: 'auto' } });
  assert.deepEqual(p('fan auto'), { kind: 'set', changes: { fan: 'A' } }, '"fan auto" is the fan speed');
  assert.deepEqual(p('on cool 24 fan high'), { kind: 'set', changes: { power: 'on', mode: 'cool', temperature: 24, fan: 'H' } });
  assert.deepEqual(p('dry at 2am daily'), { kind: 'set', changes: { mode: 'dry' }, at: { hour: 2, minute: 0 }, repeat: [0, 1, 2, 3, 4, 5, 6] });
  for (const word of ['powerful', 'econo', 'quiet', 'heat', 'on powerful']) {
    const c = p(word);
    assert.equal(c.kind, 'error', word);
    assert.match((c as { text: string }).text, /Only the remote in your room can do that/, word);
  }
  assert.match((p('18') as { text: string }).text, /18°C is below what the hall's system takes .*remote in your room can go lower/s);
  assert.equal(aircon.changesProblem({ temperature: 22 }), undefined);
  assert.match(aircon.changesProblem({ temperature: 21 })!, /below/);
  assert.match(aircon.describeChanges({ power: 'on', mode: 'dry', fan: 'L' }), /^turn ON, Dry mode, fan Low$/);
});

test('a mode change goes alone, before the rest, and the new mode\'s own settings count', async () => {
  const alice = units.get('alice-token')!;
  Object.assign(alice, { power: true, mode: 'C', setpoint: 25, fanstep: 'H', flap: 'S' });

  let reply = await chat.airconReply({ id: ALICE, name: 'Alice' }, inGroup, 'dry fan auto');
  assert.match(reply, /✅ Aircon: Dry mode\./);
  assert.match(reply, /Already as asked: fan Auto/, 'dry mode brought fan auto back by itself');
  assert.match(reply, /• Mode: Dry/);
  assert.deepEqual(controls().map((c) => c.body), [{ mode: 'D' }]);

  calls.length = 0;
  reply = await chat.airconReply({ id: ALICE, name: 'Alice' }, inGroup, 'cool 24 fan high swing on');
  assert.match(reply, /✅ Aircon: Cool mode, setpoint 24°C, fan High, swing on\./);
  assert.deepEqual(controls().map((c) => c.body), [{ mode: 'C' }, { setpoint: '24', fanstep: 'H', flap: 'S' }]);

  calls.length = 0;
  Object.assign(alice, { power: false });
  await chat.airconReply({ id: ALICE, name: 'Alice' }, inGroup, 'on dry');
  assert.deepEqual(controls().map((c) => c.body), [{ power: '1' }, { mode: 'D' }], 'power on first');

  // Nothing is sent for a setpoint the hall's system would not apply.
  calls.length = 0;
  assert.match(await chat.airconReply({ id: ALICE, name: 'Alice' }, inGroup, '18'), /remote in your room can go lower/);
  assert.equal(controls().length, 0);
  // A unit the remote set lower is shown as it is.
  Object.assign(alice, { mode: 'C', setpoint: 18 });
  assert.match(await chat.airconReply({ id: ALICE, name: 'Alice' }, inGroup, ''), /• Setpoint: 18°C/);
});

test('the assistant\'s tools know the modes and what only the remote can do', async () => {
  const own = toolsFor({ userId: ALICE, ownWords: 'put my aircon on dry' });
  units.get('alice-token')!.power = true;
  assert.match((await own.call('aircon_set', { mode: 'dry' })).text, /✅ Aircon: Dry mode\./);
  assert.equal(units.get('alice-token')!.mode, 'D');
  const tools = chat.airconTools({ userId: ALICE, who: 'Alice', chatId: group.chatId, joinedByOthers: () => false });
  for (const t of tools.filter((x) => x.name === 'aircon' || x.name === 'aircon_set')) {
    assert.match(t.description, /Powerful, econo, quiet/, t.name);
    assert.match(t.description, /22 to 30°C/, t.name);
    assert.match(t.description, /Each mode keeps its own setpoint, fan and swing/, t.name);
  }
  const below = await own.call('aircon_set', { temperature: 18 });
  assert.equal(below.isError, true);
  assert.match(below.text, /remote in your room can go lower/);
});

// ── Top-ups, pairing, Room Account, the service's own information ────

test('account commands are parsed', () => {
  const p = aircon.parseAirconCommand;
  assert.deepEqual(p('topup 20'), { kind: 'topup', amount: 20, method: 'paynow' });
  assert.deepEqual(p('topup $30 card'), { kind: 'topup', amount: 30, method: 'card' });
  assert.deepEqual(p('topup'), { kind: 'topups' }, 'alone it is still the history');
  assert.deepEqual(p('pair NYC-22-07-26-01'), { kind: 'pair', code: 'NYC-22-07-26-01', confirm: false });
  assert.deepEqual(p('roomaccount NYC-22-07-26-01 confirm'), { kind: 'roomaccount', code: 'NYC-22-07-26-01', confirm: true });
  assert.deepEqual(p('faq'), { kind: 'faq' });
  assert.deepEqual(p('info'), { kind: 'info' });
  assert.deepEqual(p('resetpassword me@example.com'), { kind: 'resetpassword', email: 'me@example.com' });
  for (const bad of ['topup 15', 'topup 60', 'topup 20 bitcoin', 'pair', 'pair x', 'roomaccount']) assert.equal(p(bad).kind, 'error', bad);
});

test('a top-up hands over a PayNow QR or a card link, for the asker\'s own wallet', async () => {
  const photos: Array<{ png: Buffer; caption: string }> = [];
  const place = { ...inGroup, sendPhoto: async (png: Buffer, caption: string) => void photos.push({ png, caption }) };
  let reply = await chat.airconReply({ id: ALICE, name: 'Alice' }, place, 'topup 20');
  assert.match(reply, /PayNow QR for \$20 posted: scan it within 15 minutes/);
  assert.equal(photos.length, 1);
  assert.ok(photos[0].png.equals(TINY_PNG));
  assert.match(photos[0].caption, /\$20 into Alice's aircon wallet/);
  assert.deepEqual(calls.find((c) => c.route === 'topup')?.body, { amount: '20', type: 'PayNow' });
  assert.equal(calls.find((c) => c.route === 'topup')?.token, 'alice-token');

  reply = await chat.airconReply({ id: ALICE, name: 'Alice' }, place, 'topup 10 card');
  assert.match(reply, /by card on this NETS page: https:\/\/apintu-prod\.daikinpayu\.com\/payment\/enets\/abc123/);

  // The wallet holds $50: with $12.50 in it, $40 is too much and $30 is the most.
  calls.length = 0;
  reply = await chat.airconReply({ id: ALICE, name: 'Alice' }, place, 'topup 40');
  assert.match(reply, /the most you can top up now is \$30/);
  assert.equal(calls.filter((c) => c.route === 'topup').length, 0);
  assert.equal(aircon.topUpRoom('50'), 0);
  assert.equal(aircon.topUpRoom('4.13'), 40);

  assert.equal(await chat.airconReply({ id: CAROL, name: 'Carol' }, place, 'topup 10'), aircon.HOW_TO_LINK);
});

test('pairing and Room Account: said first, done only with "confirm", on the asker\'s own account', async () => {
  let reply = await chat.airconReply({ id: ALICE, name: 'Alice' }, inGroup, 'pair NYC-22-07-26-01');
  assert.match(reply, /Pair your account with aircon NYC-22-07-26-01/);
  assert.match(reply, /send: \/aircon pair NYC-22-07-26-01 confirm/);
  assert.doesNotMatch(reply, /not your current room/);
  assert.equal(paired.length, 0, 'nothing is done without "confirm"');

  reply = await chat.airconReply({ id: ALICE, name: 'Alice' }, inGroup, 'pair NYC-22-09-11-01');
  assert.match(reply, /⚠️ That is not your current room\. Pair another room only when you move there, or with its resident's OK/);

  reply = await chat.airconReply({ id: ALICE, name: 'Alice' }, inGroup, 'pair nyc-22-07-26-01 confirm');
  assert.match(reply, /✅ Paired with NYC-22-07-26-01/);
  assert.deepEqual(paired, [{ route: 'ac/pair', token: 'alice-token', code: 'NYC-22-07-26-01' }]);

  reply = await chat.airconReply({ id: ALICE, name: 'Alice' }, inGroup, 'roomaccount NYC-22-07-26-01');
  assert.match(reply, /whenever anyone uses that room's remote control, your wallet pays/);
  reply = await chat.airconReply({ id: ALICE, name: 'Alice' }, inGroup, 'roomaccount NYC-22-07-26-01 confirm');
  assert.match(reply, /You are now the Room Account holder of NYC-22-07-26-01/);
  assert.equal(paired.at(-1)?.route, 'ac/default');

  assert.match(await chat.airconReply({ id: ALICE, name: 'Alice' }, inGroup, 'pair ZZZ-NOT-A-CODE confirm'), /not found/);
});

test('the assistant: a top-up on their own words posts the QR; pairing always waits for their tap', async () => {
  const files: Array<{ name: string; caption?: string }> = [];
  const own = toolsFor({ userId: ALICE, ownWords: 'top up my aircon $20', sendFile: async (_d: Buffer, name: string, caption?: string) => void files.push({ name, caption }) });
  const t = await own.call('aircon_account', { action: 'topup', amount: 20, method: 'paynow' });
  assert.match(t.text, /PayNow QR for \$20 posted/);
  assert.deepEqual(files.map((f) => f.name), ['paynow-qr.png']);

  const p = await own.call('aircon_account', { action: 'pair', code: 'NYC-22-07-26-01', method: 'paynow' });
  assert.match(p.text, /Nothing is done yet\. A card is posted/);
  assert.equal(own.cards.at(-1)?.userId, ALICE);
  assert.equal(paired.length, 0);
  assert.match(aircon.describePending(own.cards.at(-1) as never), /Pair Alice Tan's account with aircon NYC-22-07-26-01/);

  // Someone else's words: even a top-up only becomes a card.
  const vague = toolsFor({ userId: ALICE, ownWords: 'what did Bob say' });
  await vague.call('aircon_account', { action: 'topup', amount: 10, method: 'card' });
  assert.equal(vague.cards.length, 1);
  assert.equal(calls.filter((c) => c.route === 'topup').length, 1, 'only the first one asked the service');

  // A scheduled task given the aircon cannot pay or pair.
  const task = chat.airconTools({ userId: ALICE, who: 'Alice', chatId: group.chatId, joinedByOthers: () => false, allowedTask: true });
  assert.equal(task.some((x) => x.name === 'aircon_account'), false);
});

test('the service\'s own FAQ and information, and a password reset only in private', async () => {
  assert.match(await chat.airconReply({ id: ALICE, name: 'Alice' }, inGroup, 'faq'), /How do I control the aircon\?\nUse the app or the remote/);
  const info = await chat.airconReply({ id: ALICE, name: 'Alice' }, inGroup, 'info');
  assert.match(info, /\$0\.39 an hour/);
  assert.match(info, /Top-up: \$10, \$20 by PayNow or Visa\/Mastercard/);
  assert.match(info, /Temperature in the app: 22 to 26°C/);
  assert.match(info, /Manual: https:\/\/example\.invalid\/manual\.pdf/);
  assert.match(info, /11am every day/);

  assert.match(await chat.airconReply({ id: CAROL, name: 'Carol' }, inGroup, 'resetpassword c@example.com'), /private chat/);
  const dm = { chatId: CAROL, private: true };
  assert.match(await chat.airconReply({ id: CAROL, name: 'Carol' }, dm, 'resetpassword c@example.com'), /reset link/);
  await chat.airconReply({ id: CAROL, name: 'Carol' }, dm, 'resetpassword c@example.com');
  assert.match(await chat.airconReply({ id: CAROL, name: 'Carol' }, dm, 'resetpassword c@example.com'), /two password resets/);

  const tools = chat.airconTools({ userId: ALICE, who: 'Alice', chatId: group.chatId, joinedByOthers: () => false });
  assert.match(tools[0].description, /\$0\.39 an hour/);
  assert.match(tools[0].description, /11am every day/);
  assert.match(tools[0].description, /Room Account holder/);
});

test('a card answered while the run waits: the run is told what happened, not "tap it"', async () => {
  aircon.timing.cardWaitMs = 2000;
  try {
    // Alice taps at once, as people do while the answer is still being written.
    const tapping = toolsFor({ userId: ALICE, ownWords: 'pair me with my new room' });
    const realShow = tapping.cards;
    const t = chat.airconTools({
      userId: ALICE,
      who: 'Alice Tan (@alice)',
      chatId: group.chatId,
      ownWords: 'pair me with my new room',
      joinedByOthers: () => false,
      showCard: async (pending) => {
        realShow.push(pending);
        setTimeout(() => {
          assert.equal(aircon.answerConfirmation(pending.id, ALICE).kind, 'ok');
          aircon.settleCard(pending.id, '✅ Paired with NYC-22-07-26-01.');
        }, 50);
      },
    });
    const tool = t.find((x) => x.name === 'aircon_account')!;
    const result = (await tool.handler({ action: 'pair', code: 'NYC-22-07-26-01', method: 'paynow' } as never, {})) as { content: Array<{ text: string }> };
    assert.match(result.content[0].text, /answered the card\. It now shows this, which is the current state/);
    assert.match(result.content[0].text, /✅ Paired with NYC-22-07-26-01/);
    assert.doesNotMatch(result.content[0].text, /Nothing is done yet/);

    // Not tapped in time: the run says to tap it.
    aircon.timing.cardWaitMs = 30;
    const slow = toolsFor({ userId: ALICE, ownWords: 'pair me' });
    assert.match((await slow.call('aircon_account', { action: 'pair', code: 'NYC-22-07-26-01', method: 'paynow' })).text, /Nothing is done yet/);
  } finally {
    aircon.timing.cardWaitMs = 0;
  }
});

test('a card top-up asked in words posts the payment link itself (the model never has to)', async () => {
  const posted: string[] = [];
  const own = toolsFor({ userId: ALICE, ownWords: 'top up my aircon with card', postText: async (text: string) => void posted.push(text) });
  const result = await own.call('aircon_account', { action: 'topup', amount: 10, method: 'card' });
  assert.equal(posted.length, 1);
  assert.match(posted[0], /by card on this NETS page: https:\/\/apintu-prod\.daikinpayu\.com\/payment\/enets\/abc123/);
  assert.match(result.text, /Card payment link for \$10 posted\. It is already in the chat/);

  // Where nothing can be posted, the model is told to put the link in its answer as it is.
  const quiet = toolsFor({ userId: ALICE, ownWords: 'top up my aircon with card' });
  assert.match((await quiet.call('aircon_account', { action: 'topup', amount: 10, method: 'card' })).text, /put this payment link in your answer exactly as it is:\n.*https:\/\/apintu-prod/s);
});
