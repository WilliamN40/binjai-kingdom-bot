import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'payments-test-'));
process.env.CLAUDEGRAM_ENV_PATH = path.join(dataDir, 'no-such.env');
process.env.TELEGRAM_BOT_TOKEN = 'test-token';
process.env.DATA_DIR = dataDir;
process.env.SECRETARY_TIMEZONE = 'Asia/Singapore';

const { decodeBolt11 } = await import('../src/secretary/bolt11.js');
const { Sats4aiClient, parseL402Challenge, l402Authorization } = await import('../src/secretary/sats4ai.js');
const { LnbotClient } = await import('../src/secretary/lnbot.js');
const pay = await import('../src/secretary/payments.js');
const { subprocessEnv } = await import('../src/secretary/agent.js');

// Real invoices Sats4AI gave as price quotes (never paid, long expired).
const INV_864 =
  'lnbc8640n1p4sl0lnpp5vvwytv7w6ejtnhy47w0ml5mgxrk70n3779k4n39epqnef0kue4gsdp92dshgue5g9yjqtfqv9547cmpd3kzqtfqf4p4qcqzzsxqzjcsp5a64877mqw70hcjkmzxy2fxa6x2ju6gvm8z47pjlvtkr3tq8ccv0q9qxpqysgq7rvkesvr9q4pn749wehcwswcs649fjxf469j5rqkf3sglw26429qvlur6flhwgh96uccywggx3rfylvjmaapvnqh4w2z4mplm5duv9spfrgg6m';
const INV_124 =
  'lnbc1240n1p4sls6mpp5zrkcpekxwwu0scncp2jl6my52s77spruznlwvq0gs4r6lx08vtnsdp62dshgue5g9yjqtfq2ehkjcm9ypp8y6tyvajjqtfqxfkkjm3q95sycdpsxgcqzzsxqzjcsp5n6rwmuxtp2xrkkmnqvtyzvqvqjjz7aq8vmnyvwmdjjha37zmnc9s9qxpqysgqky4sw3eus9fz0t6vqppsema9zrucxkahkfxffa6d7lm754yz0hpj2v540pt92hhpltdual8jczxsfljn8ytgdjldxy2mg70hzjhjxfgpurwy7x';

test('bolt11: amount, hash, network and expiry of real invoices', () => {
  const a = decodeBolt11(INV_864);
  assert.equal(a.network, 'bitcoin');
  assert.equal(a.amountSats, 864);
  assert.match(a.paymentHash, /^[0-9a-f]{64}$/);
  assert.ok(a.expiresAt > a.timestamp);
  const b = decodeBolt11(`lightning:${INV_124.toUpperCase()}`);
  assert.equal(b.amountSats, 124);
  assert.notEqual(a.paymentHash, b.paymentHash);
});

test('bolt11: an altered or foreign string is refused', () => {
  const altered = INV_864.slice(0, 40) + (INV_864[40] === 'q' ? 'p' : 'q') + INV_864.slice(41);
  assert.throws(() => decodeBolt11(altered), /checksum/);
  assert.throws(() => decodeBolt11('lnurl1dp68gurn8ghj7um9wfmxjcm99e3k7mf0v9cxj0m385ekvcenxc6r2c35xvukxefcv5mkvv34x5ekzd3ev56nyd3hxqurzepexejxxepnxscrvwfnv9nxzcn9xq6xyefhvgcxxcmyxymnserxfq5fns'), /./);
  assert.throws(() => decodeBolt11('hello'), /Not a Lightning invoice/);
});

test('L402: challenge parsing and the Authorization header', () => {
  const c = parseL402Challenge(`L402 macaroon="MDAy", invoice="${INV_124}", Payment id="1", realm="sats4ai.com"`);
  assert.deepEqual(c, { macaroon: 'MDAy', invoice: INV_124 });
  assert.equal(parseL402Challenge('Bearer realm="x"'), undefined);
  assert.equal(l402Authorization('MDAy', 'AB'.repeat(32)), `L402 MDAy:${'ab'.repeat(32)}`);
  assert.throws(() => l402Authorization('MDAy', 'nothex'));
});

test('the wallet key never reaches subprocesses', () => {
  process.env.LNBOT_API_KEY = 'wk_secretsecretsecret';
  try {
    assert.equal(subprocessEnv().LNBOT_API_KEY, undefined);
  } finally {
    delete process.env.LNBOT_API_KEY;
  }
});

// ── a fake Sats4AI and a fake ln.bot ──
interface Fake {
  invoice: string;
  quotedSats: number;
  sats4aiPaid: boolean;
  lnbotCalls: { method: string; url: string; body?: Record<string, unknown> }[];
  balance: number;
  payStatusSequence: string[];
  payError?: { status: number; message: string } | 'network';
  preimage?: string | null;
  expiresAt: number;
}

function makeFake(): Fake {
  const t = decodeBolt11(INV_864).timestamp * 1000;
  return { invoice: INV_864, quotedSats: 864, sats4aiPaid: false, lnbotCalls: [], balance: 5000, payStatusSequence: ['pending', 'settled'], expiresAt: t + 600_000 };
}

function response(status: number, body: unknown, headers: Record<string, string> = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return { ok: status >= 200 && status < 300, status, headers: { get: (n: string) => headers[n.toLowerCase()] ?? null }, text: async () => text };
}

function fakeFetch(f: Fake) {
  return async (url: string, init?: { method?: string; body?: string }) => {
    const body = init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    if (url.endsWith('/api/mcp')) {
      const params = (body as { params: { name: string; arguments: Record<string, unknown> } }).params;
      const inner =
        params.name === 'create_payment'
          ? { success: true, paymentId: 'ab'.repeat(32), lightningInvoice: f.invoice, amountSats: f.quotedSats, expiresAt: new Date(f.expiresAt).toISOString() }
          : { success: true, paid: f.sats4aiPaid, serviceUsed: false, state: f.sats4aiPaid ? 'paid' : 'unpaid' };
      return response(200, `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify(inner) }] } })}\n\n`);
    }
    if (url.startsWith('https://api.ln.bot/')) {
      f.lnbotCalls.push({ method: init?.method ?? 'GET', url, body });
      const route = url.replace('https://api.ln.bot/v1/wallets/current', '');
      if (route === '') return response(200, { walletId: 'wal_x', balance: f.balance, onHold: 0, available: f.balance });
      if (route.startsWith('/payments/resolve')) return response(200, { type: 'bolt11', amount: decodeBolt11(f.invoice).amountSats, total: (decodeBolt11(f.invoice).amountSats ?? 0) + 4, maxFee: 20, serviceFee: 3 });
      if (route === '/payments' && init?.method === 'POST') {
        if (f.payError === 'network') throw new Error('socket hang up');
        if (f.payError) return response(f.payError.status, { error: f.payError.message });
        return response(201, { number: 7, status: f.payStatusSequence.shift() ?? 'settled', amount: decodeBolt11(f.invoice).amountSats, preimage: null });
      }
      if (route === '/payments/7') {
        const status = f.payStatusSequence.shift() ?? 'settled';
        if (status === 'settled') f.sats4aiPaid = true;
        return response(200, { number: 7, status, amount: decodeBolt11(f.invoice).amountSats, actualFee: 2, serviceFee: 3, preimage: status === 'settled' ? (f.preimage ?? null) : null });
      }
    }
    return response(404, { error: 'not found' });
  };
}

let now = 0;
function deps(f: Fake, mode: 'off' | 'mock' | 'live', over: Partial<pay.PaymentSettings> = {}, withWallet = mode === 'live'): pay.PaymentDeps {
  const doFetch = fakeFetch(f) as never;
  return {
    sats4ai: new Sats4aiClient({ fetch: doFetch }),
    lnbot: withWallet ? new LnbotClient({ apiKey: 'wk_testtesttesttest', fetch: doFetch }) : undefined,
    settings: {
      mode,
      walletConfigured: withWallet,
      maxPerPayment: 1000,
      dailyLimit: 3000,
      monthlyLimit: 10000,
      maxFee: 20,
      maxSeconds: 30,
      prefixes: ['+65', '+62'],
      services: ['voice_bridge'],
      perNumberHour: 2,
      perNumberDay: 4,
      seriesMaxDays: 7,
      ...over,
    },
    now: () => now,
    sleep: async () => undefined,
    btcSgd: async () => 115_000,
  };
}

const input = (phone = '+6591234567', over: Partial<pay.PaymentInput> = {}): pay.PaymentInput => ({
  chatId: -100,
  asker: 'William',
  askerId: 1,
  service: 'voice_bridge',
  phone,
  purpose: 'Ask the clinic if they are open',
  ...over,
});

beforeEach(() => {
  fs.rmSync(path.join(dataDir, 'payments.json'), { force: true });
  fs.rmSync(path.join(dataDir, 'payment-series.json'), { force: true });
  fs.rmSync(path.join(dataDir, 'payment-approvers.json'), { force: true });
  pay.resetPaymentsForTest();
  now = decodeBolt11(INV_864).timestamp * 1000 + 5_000;
});

after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

const noProgress = async () => undefined;
// User 1 manages chat -100; user 2 does not.
const mgr = (chatId: number, userId: number) => chatId === -100 && userId === 1;

test('requests: off mode, number rules, minutes and an invoice that does not match the quote are refused', async () => {
  const f = makeFake();
  await assert.rejects(pay.requestPayment(input(), deps(f, 'off')), /switched off/);
  await assert.rejects(pay.requestPayment(input('+14155550100'), deps(f, 'mock')), /only go to numbers starting with \+65, \+62/);
  await assert.rejects(pay.requestPayment(input('91234567'), deps(f, 'mock')), /international format/);
  await assert.rejects(pay.requestPayment(input('+6591234567', { service: 'ai_call' }), deps(f, 'mock')), /Only voice_bridge calls/);
  await assert.rejects(pay.requestPayment(input(), deps(f, 'mock', { maxSeconds: 0 })), /0 seconds/);
  f.quotedSats = 900;
  await assert.rejects(pay.requestPayment(input(), deps(f, 'mock')), /asks for 864 sats but Sats4AI quoted 900/);
});

test('requests: one open request per number, and no second payment right after one', async () => {
  const f = makeFake();
  const d = deps(f, 'mock');
  const r = await pay.requestPayment(input('+65 9123-4567'), d);
  assert.equal(r.phone, '+6591234567');
  assert.equal(r.amountSats, 864);
  assert.equal(r.minutes, 2); // the voice bridge's minimum deposit
  assert.equal(r.maxSeconds, 30);
  assert.equal(r.status, 'awaiting');
  await assert.rejects(pay.requestPayment(input(), d), /already waiting/);
  f.sats4aiPaid = true;
  assert.equal((await pay.refreshPayment(r.id, d))?.status, 'paid_external');
  await assert.rejects(pay.requestPayment(input(), d), /was paid 0 min ago/);
  // Another number is fine.
  await pay.requestPayment(input('+6598765432'), d);
});

test('mock mode: only the owner or an allowed person can approve, approval pays nothing, a second tap does nothing', async () => {
  const f = makeFake();
  const d = deps(f, 'mock');
  const r = await pay.requestPayment(input(), d);
  const notManager = await pay.approvePayment(r.id, -100, 2, 'Bob', noProgress, d, mgr);
  assert.match(notManager.toast, /Only the owner, or someone the owner allowed/);
  assert.equal(pay.findPayment(r.id)?.status, 'awaiting');
  const wrongChat = await pay.approvePayment(r.id, -999, 1, 'William', noProgress, d, mgr);
  assert.match(wrongChat.toast, /Unknown/);
  const ok = await pay.approvePayment(r.id, -100, 1, 'William', noProgress, d, mgr);
  assert.equal(ok.request?.status, 'mock_paid');
  assert.equal(f.lnbotCalls.length, 0);
  const again = await pay.approvePayment(r.id, -100, 1, 'William', noProgress, d, mgr);
  assert.match(again.toast, /Already/);
  assert.equal(pay.walletSpent(now, 86_400_000, 20), 0);
});

test('mock request stays mock even if the host is switched to live later', async () => {
  const f = makeFake();
  const r = await pay.requestPayment(input(), deps(f, 'mock'));
  const d = await pay.approvePayment(r.id, -100, 1, 'William', noProgress, deps(f, 'live'), mgr);
  assert.equal(d.request?.status, 'mock_paid');
  assert.equal(f.lnbotCalls.filter((c) => c.method === 'POST').length, 0);
});

test('live: a manager tap pays exactly that invoice once, with an idempotency key, and it counts as spent', async () => {
  const f = makeFake();
  const d = deps(f, 'live');
  const r = await pay.requestPayment(input(), d);
  const progress: string[] = [];
  const res = await pay.approvePayment(r.id, -100, 1, 'William', async (x) => void progress.push(x.status), d, mgr);
  assert.equal(res.request?.status, 'paid');
  assert.deepEqual(progress, ['paying']);
  const posts = f.lnbotCalls.filter((c) => c.method === 'POST');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].body?.target, INV_864);
  assert.equal(posts[0].body?.idempotencyKey, `sats4ai-${r.id}`);
  assert.equal(posts[0].body?.maxFee, 17);
  assert.equal(pay.findPayment(r.id)?.feeSats, 5);
  assert.equal(pay.walletSpent(now, 86_400_000, 20), 869);
  const again = await pay.approvePayment(r.id, -100, 1, 'William', noProgress, d, mgr);
  assert.match(again.toast, /Already/);
  assert.equal(f.lnbotCalls.filter((c) => c.method === 'POST').length, 1);
});

test('live: per-payment, daily and balance limits stop the payment before anything is sent', async () => {
  const f = makeFake();
  let r = await pay.requestPayment(input(), deps(f, 'live', { maxPerPayment: 500 }));
  let res = await pay.approvePayment(r.id, -100, 1, 'William', noProgress, deps(f, 'live', { maxPerPayment: 500 }), mgr);
  assert.match(res.toast, /over the 500-sat limit/);
  assert.equal(pay.findPayment(r.id)?.status, 'awaiting');

  res = await pay.approvePayment(r.id, -100, 1, 'William', noProgress, deps(f, 'live', { dailyLimit: 800 }), mgr);
  assert.match(res.toast, /daily limit/);

  f.balance = 100;
  res = await pay.approvePayment(r.id, -100, 1, 'William', noProgress, deps(f, 'live'), mgr);
  assert.equal(res.request?.status, 'awaiting');
  assert.match(res.request?.note ?? '', /has 100 sats/);
  assert.equal(f.lnbotCalls.filter((c) => c.method === 'POST').length, 0);

  // The day's spending is remembered: after one paid call the next one would pass the daily cap.
  f.balance = 5000;
  res = await pay.approvePayment(r.id, -100, 1, 'William', noProgress, deps(f, 'live', { dailyLimit: 1700 }), mgr);
  assert.equal(res.request?.status, 'paid');
  f.sats4aiPaid = false;
  f.payStatusSequence = ['pending', 'settled'];
  r = await pay.requestPayment(input('+6598765432'), deps(f, 'live', { dailyLimit: 1700 }));
  res = await pay.approvePayment(r.id, -100, 1, 'William', noProgress, deps(f, 'live', { dailyLimit: 1700 }), mgr);
  assert.match(res.toast, /daily limit \(869 of 1700/);
});

test('live: a refused payment is failed (not spent); no answer is unknown (spent, no retry)', async () => {
  const f = makeFake();
  f.payError = { status: 400, message: 'Not enough balance' };
  let r = await pay.requestPayment(input(), deps(f, 'live'));
  let res = await pay.approvePayment(r.id, -100, 1, 'William', noProgress, deps(f, 'live'), mgr);
  assert.equal(res.request?.status, 'failed');
  assert.equal(pay.walletSpent(now, 86_400_000, 20), 0);

  f.payError = 'network';
  r = await pay.requestPayment(input('+6598765432'), deps(f, 'live'));
  res = await pay.approvePayment(r.id, -100, 1, 'William', noProgress, deps(f, 'live'), mgr);
  assert.equal(res.request?.status, 'unknown');
  assert.equal(pay.walletSpent(now, 86_400_000, 20), 864 + 20);
  await assert.rejects(pay.requestPayment(input('+6598765432'), deps(f, 'live')), /was paid/);
});

test('live: a receipt that does not match the invoice is flagged', async () => {
  const f = makeFake();
  f.preimage = '00'.repeat(32);
  const r = await pay.requestPayment(input(), deps(f, 'live'));
  const res = await pay.approvePayment(r.id, -100, 1, 'William', noProgress, deps(f, 'live'), mgr);
  assert.equal(res.request?.status, 'unknown');
  assert.match(res.request?.note ?? '', /receipt does not match/);
});

test('an invoice someone already paid from their own wallet is never paid again', async () => {
  const f = makeFake();
  const r = await pay.requestPayment(input(), deps(f, 'live'));
  f.sats4aiPaid = true;
  const res = await pay.approvePayment(r.id, -100, 1, 'William', noProgress, deps(f, 'live'), mgr);
  assert.equal(res.request?.status, 'paid_external');
  assert.equal(f.lnbotCalls.filter((c) => c.method === 'POST').length, 0);
});

test('cancel: the asker or a manager; expired invoices cannot be approved', async () => {
  const f = makeFake();
  const d = deps(f, 'mock');
  const r = await pay.requestPayment(input(), d);
  assert.match(pay.cancelPayment(r.id, -100, 2, 'Bob', d, mgr).toast, /Only the asker/);
  assert.equal(pay.cancelPayment(r.id, -100, 1, 'William', d, mgr).request?.status, 'cancelled');
  const r2 = await pay.requestPayment(input('+6598765432'), d);
  now = f.expiresAt + 1;
  const res = await pay.approvePayment(r2.id, -100, 1, 'William', noProgress, d, mgr);
  assert.equal(res.request?.status, 'expired');
});

test('the posted message: buttons only while awaiting, the purpose labelled, the invoice included', async () => {
  const f = makeFake();
  const d = deps(f, 'live', { maxPerPayment: 500 });
  const r = await pay.requestPayment(input(), d);
  const shown = pay.renderPayment(r, d);
  assert.match(shown.text, /Purpose \(written by the bot, check it\): Ask the clinic/);
  assert.ok(shown.text.includes(INV_864));
  assert.match(shown.text, /over the 500-sat limit/);
  assert.deepEqual(shown.buttons?.[0].map((b) => b.callback_data), [`pay:${r.id}:no`]);
  const ok = pay.renderPayment(r, deps(f, 'live'));
  assert.deepEqual(ok.buttons?.[0].map((b) => b.callback_data), [`pay:${r.id}:ok`, `pay:${r.id}:no`]);
  pay.cancelPayment(r.id, -100, 1, 'William', d, mgr);
  const done = pay.renderPayment(pay.findPayment(r.id)!, d);
  assert.equal(done.buttons, undefined);
  assert.ok(!done.text.includes(INV_864));
});

test('ln.bot client refuses anything but a BOLT11 invoice as a payment target', async () => {
  const f = makeFake();
  const c = new LnbotClient({ apiKey: 'wk_testtesttesttest', fetch: fakeFetch(f) as never });
  await assert.rejects(c.pay('someone@ln.bot', 20, 'k', 'r'), /Only a BOLT11 invoice/);
  await assert.rejects(c.pay('lnurl1dp68gurn8ghj7', 20, 'k', 'r'), /Only a BOLT11 invoice/);
  assert.throws(() => new LnbotClient({ apiKey: 'sk-nope' }), /ln.bot key/);
});


test('limits that are missing or not numbers count as 0 (payments stop, never unlimited)', async () => {
  assert.equal(pay.paymentLimit(Number.NaN), 0);
  assert.equal(pay.paymentLimit(-5), 0);
  assert.equal(pay.paymentLimit(400.7), 400);
  const f = makeFake();
  const r = await pay.requestPayment(input(), deps(f, 'live', { maxPerPayment: 0 }));
  const res = await pay.approvePayment(r.id, -100, 1, 'William', noProgress, deps(f, 'live', { maxPerPayment: 0 }), mgr);
  assert.match(res.toast, /over the 0-sat limit/);
  assert.equal(f.lnbotCalls.filter((c) => c.method === 'POST').length, 0);
});

test('a payment cut off by a restart is unknown (spent) after the restart, never retried', async () => {
  const f = makeFake();
  const r = await pay.requestPayment(input(), deps(f, 'live'));
  const file = path.join(dataDir, 'payments.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  saved.requests[0].status = 'paying';
  saved.requests[0].decidedAt = now;
  fs.writeFileSync(file, JSON.stringify(saved));
  pay.resetPaymentsForTest();
  assert.equal(pay.findPayment(r.id)?.status, 'unknown');
  assert.equal(pay.walletSpent(now, 86_400_000, 20), 864 + 20);
  const res = await pay.approvePayment(r.id, -100, 1, 'William', noProgress, deps(f, 'live'), mgr);
  assert.match(res.toast, /Already/);
});

test('mock mode with a wallet key: read-only preview of what would be paid, nothing sent', async () => {
  const f = makeFake();
  const d = deps(f, 'mock', {}, true);
  const r = await pay.requestPayment(input(), d);
  const res = await pay.approvePayment(r.id, -100, 1, 'William', noProgress, d, mgr);
  assert.equal(res.request?.status, 'mock_paid');
  assert.match(res.request?.note ?? '', /would pay 864 sats \+ 4 fee, from 5000 sats available/);
  assert.equal(f.lnbotCalls.filter((c) => c.method === 'POST').length, 0);
  assert.equal(pay.walletSpent(now, 86_400_000, 20), 0);
});


test('the card shows the real cost (one billed minute + fees) in sats and Singapore dollars', async () => {
  const f = makeFake();
  f.invoice = INV_124;
  f.quotedSats = 124;
  const d = deps(f, 'live');
  now = decodeBolt11(INV_124).timestamp * 1000 + 5_000;
  f.expiresAt = now + 600_000;
  const r = await pay.requestPayment(input(), d);
  assert.deepEqual(pay.expectedCost(r), { sats: 66, refundSats: 62 });
  assert.equal(r.sgdPerBtc, 115_000);
  const shown = pay.renderPayment(r, d);
  assert.match(shown.text, /Real cost: about 66 sats ≈ S\$0\.076 if answered \(voicemail counts\), and the other 62 sats come back; if nobody answers, only about 4 sats of fees/);
  assert.match(shown.text, /Deposit: 124 sats ≈ S\$0\.14\n/);
  assert.equal(shown.buttons?.[0][0].text, '✅ Pay (costs ~66 sats ≈ S$0.076)');
  assert.equal(pay.sgdText(66, undefined), '');
});

test('only the owner can let someone pay; that person can then pay, and the owner’s condition is shown', async () => {
  const owner = (id: number | undefined) => id === 1;
  assert.throws(() => pay.grantApprover(-100, { id: 5, name: 'Steven' }, 'x', 2, 'Bob', owner), /Only the bot's owner/);
  const a = pay.grantApprover(-100, { id: 5, name: 'Steven' }, 'as long as he agrees the charge goes into PINtu split', 1, 'William', owner);
  assert.equal(a.condition, 'as long as he agrees the charge goes into PINtu split');
  assert.equal(pay.approverOf(-100, 5)?.name, 'Steven');
  assert.equal(pay.approverOf(-999, 5), undefined); // per group

  const f = makeFake();
  const d = deps(f, 'live');
  const r = await pay.requestPayment(input(), d);
  // The default check: the owner or an allowed person. A manager who was not allowed cannot pay.
  const notAllowed = await pay.approvePayment(r.id, -100, 7, 'Manager Max', noProgress, d);
  assert.match(notAllowed.toast, /Only the owner, or someone the owner allowed/);
  const res = await pay.approvePayment(r.id, -100, 5, 'Steven', noProgress, d);
  assert.equal(res.request?.status, 'paid');
  assert.match(pay.renderPayment(res.request!, d).text, /Approved by Steven \(owner's condition: as long as he agrees the charge goes into PINtu split\)/);

  assert.throws(() => pay.revokeApprover(-100, 5, 5, owner), /Only the bot's owner/);
  assert.equal(pay.revokeApprover(-100, 5, 1, owner), true);
  assert.equal(pay.approverOf(-100, 5), undefined);
});


test('at most 2 paid calls per number an hour (and 4 a day), whoever paid', async () => {
  const f = makeFake();
  const d = deps(f, 'mock');
  const r = await pay.requestPayment(input(), d);
  // Two earlier calls to this number in the last hour (15 and 30 minutes ago), paid by someone's own wallet.
  const file = path.join(dataDir, 'payments.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  const first = saved.requests[0];
  saved.requests = [
    { ...first, id: 'aaaaaaa1', status: 'paid_external', decidedAt: now - 15 * 60_000 },
    { ...first, id: 'aaaaaaa2', status: 'paid_external', decidedAt: now - 30 * 60_000 },
  ];
  fs.writeFileSync(file, JSON.stringify(saved));
  pay.resetPaymentsForTest();
  await assert.rejects(pay.requestPayment(input(), d), /already called 2 time\(s\) in the last hour \(limit 2 an hour, 4 a day\)/);
  await pay.requestPayment(input('+6598765432'), d); // other numbers are fine
  assert.ok(r.id);
});

const owner = (id: number | undefined) => id === 1;
const posts = (f: Fake) => f.lnbotCalls.filter((c) => c.method === 'POST');
const scope = { id: 'abcd', createdAt: '2026-12-02T01:00:00Z', createdById: 1 };
function proposal(d: pay.PaymentDeps, over: Partial<pay.SeriesInput> = {}) {
  return pay.proposePaymentSeries({
    ...input(), maxCalls: 2, maxCallSats: 900, maxTotalSats: 1800, expiresAt: now + 60_000, ...over,
  }, d);
}
const okSeries = (p: pay.PaymentSeries, d: pay.PaymentDeps, id = 1) => pay.decidePaymentSeries(p.chatId, p.id, true, id, id === 1 ? 'William' : 'Steven', d, owner);
const seriesRequest = (p: pay.PaymentSeries, d: pay.PaymentDeps, over: Partial<pay.PaymentInput> = {}) =>
  pay.requestPayment(input(p.phone, { seriesId: p.id, ...over }), d, owner);
const charge = (r: pay.PayRequest, d: pay.PaymentDeps, schedule?: pay.PaymentSchedule) =>
  pay.payFromSeries(r.id, r.chatId, schedule, noProgress, d, owner);

test('a proposal spends nothing and needs an owner OK, then the exact approval survives restart', async () => {
  const f = makeFake();
  const d = deps(f, 'live');
  const p = proposal(d);
  assert.match(pay.renderPaymentSeries(p, d).text, /Waiting for OK/);
  assert.throws(() => okSeries(p, d, 2), /Only the owner/);
  await assert.rejects(seriesRequest(p, d), /needs a current OK/);
  assert.equal(posts(f).length, 0);
  okSeries(p, d);
  pay.resetPaymentsForTest();
  const r = await seriesRequest(p, d);
  assert.equal(pay.renderPayment(r, d).buttons, undefined);
  const [one, two] = await Promise.all([charge(r, d), charge(r, d)]);
  assert.equal(one.request?.status, 'paid');
  assert.match(two.toast, /Already/);
  assert.equal(posts(f).length, 1);
  assert.match(pay.renderPayment(r, d).text, /Automatically approved by William/);
  assert.match(pay.listPaymentSeries(-100, d), /1\/2 payments, 869\/1800 sats/);
});

test('without a series, a single request still needs a Pay tap', async () => {
  const f = makeFake();
  const d = deps(f, 'live');
  const r = await pay.requestPayment(input(), d);
  assert.match((await charge(r, d)).toast, /needs a Pay tap/);
  assert.equal(posts(f).length, 0);
  await pay.approvePayment(r.id, -100, 1, 'William', noProgress, d, mgr);
  assert.equal(posts(f).length, 1);
});

test('a designated payer can OK the whole series under the owner condition, and renewal invalidates the old grant', async () => {
  const f = makeFake();
  const d = deps(f, 'live');
  const delegate = pay.grantApprover(-100, { id: 5, name: 'Steven' }, 'agrees to repay me in person', 1, 'William', owner);
  const p = proposal(d, { delegate });
  assert.match(pay.renderPaymentSeries(p, d).text, /condition for the entire series: agrees to repay me in person/);
  assert.throws(() => okSeries(p, d, 2), /Only Steven/);
  okSeries(p, d, 5);
  const r = await seriesRequest(p, d);
  assert.equal((await charge(r, d)).request?.status, 'paid');
  assert.match(pay.renderPayment(r, d).text, /Automatically approved by Steven.*agrees to repay me in person/);

  const other = proposal(d, { delegate, phone: '+6598765432' });
  okSeries(other, d, 5);
  pay.revokeApprover(-100, 5, 1, owner);
  pay.grantApprover(-100, { id: 5, name: 'Steven' }, 'agrees to repay me in person', 1, 'William', owner);
  await assert.rejects(seriesRequest(other, d), /needs a current OK/);
  assert.equal(posts(f).length, 1);
});

test('Telegram only accepts Steven’s OK on the issued card with his condition visible', async () => {
  const { secretaryMiddleware } = await import('../src/secretary/group.js');
  const { enableGroup } = await import('../src/secretary/state.js');
  const delegate = pay.grantApprover(-100, { id: 5, name: 'Steven' }, 'repays me in person', 1, 'William', owner);
  enableGroup(-100, { title: 'Test', enabledBy: 1 });
  const d = pay.paymentDeps();
  const p = proposal(d, { delegate, expiresAt: Date.now() + 60_000 });
  const shown = pay.renderPaymentSeries(p, d);
  pay.setSeriesMessage(-100, p.id, 123);
  const data = shown.buttons[0][0].callback_data;
  const answers: string[] = [];
  const api = { deleteMyCommands: async () => true, editMessageText: async () => true };
  const tap = (id: number, text: string, messageId = 123) => secretaryMiddleware({
    api,
    callbackQuery: { data, message: { chat: { id: -100 }, message_id: messageId, text }, from: { id, first_name: 'Test' } },
    answerCallbackQuery: async ({ text }: { text: string }) => void answers.push(text),
  } as never, async () => assert.fail('The payment button was not handled.'));
  await tap(5, shown.text, 124);
  await tap(5, shown.text.replace('repays me in person', 'no conditions'));
  await tap(7, shown.text);
  assert.equal(pay.findPaymentSeries(-100, p.id)?.approved, undefined);
  assert.match(answers[0], /no longer matches/);
  assert.match(answers[1], /no longer matches/);
  assert.match(answers[2], /Only Steven/);
  await tap(5, shown.text);
  assert.equal(pay.findPaymentSeries(-100, p.id)?.approved?.userId, 5);
  assert.equal(answers.at(-1), 'Series approved.');
});

test('series enforces requester, destination, service, group and expiry', async () => {
  const f = makeFake();
  const d = deps(f, 'live', { services: ['voice_bridge', 'ai_call'] });
  const p = proposal(d);
  okSeries(p, d);
  await assert.rejects(seriesRequest(p, d, { phone: '+6598765432' }), /outside this approval/);
  await assert.rejects(seriesRequest(p, d, { service: 'ai_call' }), /outside this approval/);
  await assert.rejects(seriesRequest(p, d, { askerId: 7 }), /outside this approval/);
  await assert.rejects(seriesRequest(p, d, { chatId: -999 }), /needs a current OK/);
  now = p.expiresAt;
  await assert.rejects(seriesRequest(p, d), /needs a current OK/);
  assert.equal(posts(f).length, 0);
});

test('one OK covers two scheduled runs and a run cannot pay twice or borrow another schedule', async () => {
  const f = makeFake();
  const d = deps(f, 'live');
  const p = proposal(d, { expiresAt: now + 3_600_000, schedule: { ...scope, description: 'Twice, to check whether the clinic is open' } });
  assert.match(pay.renderPaymentSeries(p, d).text, /Twice, to check/);
  okSeries(p, d);
  await assert.rejects(seriesRequest(p, d), /does not apply to this schedule/);
  await assert.rejects(seriesRequest(p, d, { schedule: { ...scope, createdAt: 'different' }, scheduledRunId: 'wrong' }), /needs a current OK/);
  const run = (id: string) => pay.requestPayment(input(p.phone, { schedule: scope, scheduledRunId: id }), d, owner);
  const first = await run('run-one');
  assert.equal((await charge(first, d, scope)).request?.status, 'paid');
  await assert.rejects(run('run-one'), /already requested a payment/);
  f.invoice = INV_124;
  f.quotedSats = 124;
  now = decodeBolt11(INV_124).timestamp * 1000 + 5_000;
  f.expiresAt = now + 600_000;
  f.sats4aiPaid = false;
  f.payStatusSequence = ['pending', 'settled'];
  assert.equal((await charge(await run('run-two'), d, scope)).request?.status, 'paid');
  await assert.rejects(run('run-three'), /payment count or total budget/);
  assert.equal(posts(f).length, 2);
});

test('series respects its payment and total caps and mock approval cannot spend in live mode', async () => {
  const f = makeFake();
  const d = deps(f, 'mock', { perNumberHour: 5 });
  const tooSmall = proposal(d, { maxCallSats: 880 });
  okSeries(tooSmall, d);
  await assert.rejects(seriesRequest(tooSmall, d), /per-payment cap/);
  const p = proposal(d, { maxTotalSats: 1700 });
  okSeries(p, d);
  assert.equal((await charge(await seriesRequest(p, d), d)).request?.status, 'mock_paid');
  await assert.rejects(seriesRequest(p, d), /remaining budget/);
  await assert.rejects(seriesRequest(p, deps(f, 'live')), /mode changed/);
  assert.equal(posts(f).length, 0);
});

test('series revocation or a delegate losing wallet rights during preflight stops payment', async () => {
  for (const revokeDelegate of [false, true]) {
    const f = makeFake();
    const d = deps(f, 'live');
    const delegate = revokeDelegate ? pay.grantApprover(-100, { id: 5, name: 'Steven' }, 'repays me', 1, 'William', owner) : undefined;
    const p = proposal(d, { delegate });
    okSeries(p, d, delegate?.userId ?? 1);
    const r = await seriesRequest(p, d);
    const balance = d.lnbot!.balance.bind(d.lnbot);
    d.lnbot!.balance = async () => {
      if (revokeDelegate) pay.revokeApprover(-100, 5, 1, owner);
      else pay.decidePaymentSeries(-100, p.id, false, 1, 'William', d, owner);
      return balance();
    };
    assert.equal((await charge(r, d)).request?.status, 'failed');
    assert.match(r.note ?? '', /needs a current OK|revoked/);
    assert.equal(posts(f).length, 0);
  }
});

test('unknown wallet outcomes consume the series budget and cannot be retried', async () => {
  const f = makeFake();
  f.payError = 'network';
  const d = deps(f, 'live');
  const p = proposal(d, { maxTotalSats: 900 });
  okSeries(p, d);
  const r = await seriesRequest(p, d);
  assert.equal((await charge(r, d)).request?.status, 'unknown');
  pay.resetPaymentsForTest();
  await charge(r, d);
  assert.equal(posts(f).length, 1);
  assert.match(pay.listPaymentSeries(-100, d), /1\/2 payments, 884\/900 sats/);
});

test('parallel requests for one number across groups create only one invoice request', async () => {
  const f = makeFake();
  const d = deps(f, 'live');
  const results = await Promise.allSettled([
    pay.requestPayment(input(), d),
    pay.requestPayment(input('+65 9123-4567', { chatId: -999 }), d),
  ]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(results.filter((r) => r.status === 'rejected').length, 1);
  assert.equal(pay.listPayments(-100).length + pay.listPayments(-999).length, 1);
});

test('per-number hourly and daily limits and cooldown apply across groups', async () => {
  const f = makeFake();
  const d = deps(f, 'live');
  const r = await pay.requestPayment(input(), d);
  const file = path.join(dataDir, 'payments.json');
  const writeHistory = (ages: number[]) => {
    fs.writeFileSync(file, JSON.stringify({ requests: ages.map((age, i) => ({
      ...r, id: `prior-${i}`, status: 'paid_external', decidedAt: now - age,
    })) }));
    pay.resetPaymentsForTest();
  };
  const otherChat = input(undefined, { chatId: -999 });
  writeHistory([15 * 60_000, 30 * 60_000]);
  await assert.rejects(pay.requestPayment(otherChat, d), /already called 2 time/);
  writeHistory([2, 3, 4, 5].map((hours) => hours * 3_600_000));
  await assert.rejects(pay.requestPayment(otherChat, d), /already called 4 time\(s\) today/);
  writeHistory([60_000]);
  await assert.rejects(pay.requestPayment(otherChat, d), /was paid 1 min ago/);
});

test('series uses the same wallet checks and rejects invalid quotes before sending funds', async () => {
  const f = makeFake();
  const d = deps(f, 'live');
  const p = proposal(d);
  okSeries(p, d);
  await assert.rejects(seriesRequest(p, deps(f, 'live', { dailyLimit: 800 })), /daily limit/);
  await assert.rejects(seriesRequest(p, deps(f, 'live', { monthlyLimit: 800 })), /monthly limit/);
  await assert.rejects(seriesRequest(p, deps(f, 'live', { maxPerPayment: 800 })), /one payment/);
  const r = await seriesRequest(p, d);
  d.lnbot!.quote = async () => ({ amount: 864, total: NaN });
  assert.equal((await charge(r, d)).request?.status, 'failed');
  assert.match(r.note ?? '', /invalid fee quote/);
  assert.equal(posts(f).length, 0);
});

test('a zero routing quote uses the wallet minimum while reserving its separate service fee', async () => {
  const f = makeFake();
  const d = deps(f, 'live');
  const p = proposal(d);
  okSeries(p, d);
  d.lnbot!.quote = async () => ({ amount: 864, total: 867, maxFee: 0, serviceFee: 3 });
  assert.equal((await charge(await seriesRequest(p, d), d)).request?.status, 'paid');
  assert.equal(posts(f)[0].body?.maxFee, 1);
});

test('duplicate payment hashes cannot be charged from two separate approved series', async () => {
  const f = makeFake();
  const d = deps(f, 'live');
  const p = proposal(d);
  const duplicate = proposal(d, { phone: '+6598765432' });
  okSeries(p, d);
  okSeries(duplicate, d);
  await charge(await seriesRequest(p, d), d);
  f.sats4aiPaid = false;
  const r = await seriesRequest(duplicate, d);
  assert.match((await charge(r, d)).toast, /invoice is already paid/);
  assert.equal(posts(f).length, 1);
});

test('more than 500 requests cannot evict spending that still counts toward monthly limits', async () => {
  const f = makeFake();
  const d = deps(f, 'live');
  const r = await pay.requestPayment(input(), d);
  const history = [
    { ...r, id: 'old-paid', status: 'paid', decidedAt: now - 2 * 86_400_000, feeSats: 5 },
    ...Array.from({ length: 500 }, (_, i) => ({ ...r, id: `cancelled-${i}`, status: 'cancelled' })),
  ];
  fs.writeFileSync(path.join(dataDir, 'payments.json'), JSON.stringify({ requests: history }));
  pay.resetPaymentsForTest();
  await pay.requestPayment(input('+6598765432'), d);
  assert.equal(pay.walletSpent(now, 30 * 86_400_000, 20), 869);
  pay.resetPaymentsForTest();
  assert.equal(pay.walletSpent(now, 30 * 86_400_000, 20), 869);
});

test('corrupted ledger or series approvals stop payments instead of resetting spending or rights', async () => {
  const f = makeFake();
  const d = deps(f, 'live');
  fs.writeFileSync(path.join(dataDir, 'payments.json'), '{broken');
  await assert.rejects(pay.requestPayment(input(), d));
  assert.equal(posts(f).length, 0);
  fs.writeFileSync(path.join(dataDir, 'payment-series.json'), '{broken');
  assert.throws(() => pay.findPaymentSeries(-100, 'missing'));
});


test('a payment series cannot run longer than the host allows (default 7 days)', () => {
  const f = makeFake();
  const d = deps(f, 'live');
  assert.throws(() => proposal(d, { expiresAt: now + 8 * 86_400_000 }), /at most 7 day\(s\)/);
  assert.throws(() => proposal(deps(f, 'live', { seriesMaxDays: 0 })), /at most 0 day\(s\)/);
  assert.ok(proposal(d, { expiresAt: now + 6 * 86_400_000 }).id);
});
