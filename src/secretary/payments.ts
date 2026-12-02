/**
 * Paying Sats4AI phone calls, with a person in the loop for every payment.
 *
 *   1. The secretary asks for a call payment (tool call_payment_request; owner/manager askers
 *      only). It names the service, the number, the minutes and a purpose. It never gives an
 *      invoice or an amount: this code asks Sats4AI for the invoice itself, decodes it and checks
 *      that it asks for exactly the quoted amount.
 *   2. The bot posts the request in the group: what, to whom, how long, how much, who asked,
 *      with "Pay from wallet" / "Cancel" buttons and the invoice itself, so anyone can also pay
 *      it from their own wallet (the QR / copy-paste fallback; it works in every mode).
 *   3. Only the owner or a manager can tap "Pay". The tap is a Telegram callback from that
 *      person's user id: nothing the model writes can press it. Then, in PAYMENTS_MODE=live, the
 *      bot pays that one invoice from the ln.bot wallet (idempotency key = request id); in "mock"
 *      it pays nothing and says so.
 *   4. The secretary waits (call_payment_status) and gets the paymentId once Sats4AI sees it
 *      paid, then places the call through the sats4ai MCP server.
 *
 * Limits (host .env only): per payment, per rolling day and month, max fee, max call minutes,
 * allowed number prefixes. A payment whose outcome is unknown counts as spent. Every request
 * is kept in DATA_DIR/payments.json. Nothing here runs without a tap.
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { config } from '../config.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { decodeBolt11 } from './bolt11.js';
import { LnbotClient, LnbotError } from './lnbot.js';
import { Sats4aiClient } from './sats4ai.js';
import { isOwner } from './state.js';

/**
 * Who may pay from the wallet: the bot's owner (it is the owner's wallet), and people the owner
 * allowed in that group (/wallet allow, or by asking the bot), from the Telegram user id of the tap only.
 */
export type ManagerCheck = (chatId: number, userId: number) => boolean;
const groupManager: ManagerCheck = (chatId, userId) => isOwner(userId) || approverOf(chatId, userId) !== undefined;

export interface Approver {
  userId: number;
  name: string;
  /** The owner's condition, shown whenever this person pays (e.g. "the charge goes into PINtu split"). */
  condition?: string;
  grantedBy: string;
  grantedAt: string;
}

let approvers: Record<string, Approver[]> | undefined;
function approversPath(): string {
  return path.join(config.DATA_DIR, 'payment-approvers.json');
}
function loadApprovers(): Record<string, Approver[]> {
  if (!approvers) {
    try {
      approvers = JSON.parse(fs.readFileSync(approversPath(), 'utf8')) as Record<string, Approver[]>;
    } catch {
      approvers = {};
    }
  }
  return approvers;
}
function saveApprovers(): void {
  fs.mkdirSync(config.DATA_DIR, { recursive: true });
  atomicWriteFileSync(approversPath(), JSON.stringify(loadApprovers(), null, 2));
}

export function listApprovers(chatId: number): Approver[] {
  return [...(loadApprovers()[String(chatId)] ?? [])];
}

export function approverOf(chatId: number, userId: number): Approver | undefined {
  return loadApprovers()[String(chatId)]?.find((a) => a.userId === userId);
}

/** Lets a person pay from the wallet in this group. Only the owner can (checked by Telegram user id). */
export function grantApprover(
  chatId: number,
  person: { id: number; name: string },
  condition: string | undefined,
  byUserId: number | undefined,
  byLabel: string,
  ownerCheck: (id: number | undefined) => boolean = isOwner,
): Approver {
  if (!ownerCheck(byUserId)) throw new Error('Only the bot\'s owner can let someone pay from the wallet.');
  const all = loadApprovers();
  const list = (all[String(chatId)] ??= []);
  const entry: Approver = {
    userId: person.id,
    name: person.name.slice(0, 100),
    ...(condition?.trim() ? { condition: condition.replace(/\s+/g, ' ').trim().slice(0, 300) } : {}),
    grantedBy: byLabel,
    grantedAt: new Date().toISOString(),
  };
  const i = list.findIndex((a) => a.userId === person.id);
  if (i >= 0) list[i] = entry;
  else list.push(entry);
  saveApprovers();
  return entry;
}

/** Takes the right back. Only the owner. Returns false when the person had no right. */
export function revokeApprover(chatId: number, userId: number, byUserId: number | undefined, ownerCheck: (id: number | undefined) => boolean = isOwner): boolean {
  if (!ownerCheck(byUserId)) throw new Error('Only the bot\'s owner can change who may pay from the wallet.');
  const list = loadApprovers()[String(chatId)];
  const i = list?.findIndex((a) => a.userId === userId) ?? -1;
  if (!list || i < 0) return false;
  list.splice(i, 1);
  saveApprovers();
  return true;
}

export type PayService = 'voice_bridge' | 'place_call' | 'ai_call';
export const PAY_SERVICES: Record<PayService, { tool: string; label: string; minMinutes: number }> = {
  voice_bridge: { tool: 'voice_bridge_open', label: 'voice bridge call (the bot talks)', minMinutes: 2 },
  place_call: { tool: 'place_call', label: 'spoken-message call', minMinutes: 1 },
  ai_call: { tool: 'ai_call', label: "AI-agent call (Sats4AI's agent talks)", minMinutes: 1 },
};

export type PayStatus =
  | 'awaiting' // posted, nobody has paid or decided yet
  | 'paying' // a manager approved; the wallet payment is under way
  | 'paid' // paid from the wallet and seen as paid by Sats4AI
  | 'paid_external' // somebody paid the invoice from their own wallet
  | 'mock_paid' // approved in mock mode: nothing was paid
  | 'failed' // the wallet payment failed: nothing was spent
  | 'unknown' // the wallet payment's outcome is unclear: counted as spent
  | 'cancelled'
  | 'expired';

export interface PayRequest {
  id: string;
  chatId: number;
  threadId?: number;
  asker: string;
  askerId: number;
  service: PayService;
  phone: string;
  /** Longest the call may last, in seconds (the bot hangs up then). */
  maxSeconds: number;
  /** Minutes paid for: the service's minimum deposit; unused time is refunded. */
  minutes: number;
  /** Written by the model: shown labelled as such. */
  purpose: string;
  paymentId: string;
  invoice: string;
  paymentHash: string;
  amountSats: number;
  /** Singapore dollars per bitcoin when the request was made (for showing costs), if known. */
  sgdPerBtc?: number;
  expiresAt: number;
  status: PayStatus;
  createdAt: number;
  decidedBy?: string;
  /** The owner's condition for the person who approved, if any (e.g. "charge goes into PINtu split"). */
  decidedCondition?: string;
  decidedAt?: number;
  feeSats?: number;
  lnbotPayment?: number;
  note?: string;
  messageId?: number;
  mode: 'mock' | 'live';
}

export interface PaymentSettings {
  mode: 'off' | 'mock' | 'live';
  walletConfigured: boolean;
  maxPerPayment: number;
  dailyLimit: number;
  monthlyLimit: number;
  maxFee: number;
  /** Longest a call may last, in seconds. The deposit is the service's minimum (unused time is refunded). */
  maxSeconds: number;
  prefixes: string[];
  services: PayService[];
  /** Paid calls to one number per rolling hour and day (requests that were not cancelled, failed or expired). */
  perNumberHour: number;
  perNumberDay: number;
  /** Lightning address unused call time is refunded to (the wallet's own), if set. */
  refundAddress?: string;
}

/** A limit that is missing or not a number counts as 0: payments stop instead of running unlimited. */
export const paymentLimit = (v: number) => (Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
const limit = paymentLimit;

export function paymentSettings(): PaymentSettings {
  const services = config.CALL_ALLOWED_SERVICES.split(',')
    .map((x) => x.trim())
    .filter((x): x is PayService => x in PAY_SERVICES);
  const refund = config.PAY_REFUND_ADDRESS?.trim();
  return {
    mode: config.PAYMENTS_MODE,
    walletConfigured: Boolean(config.LNBOT_API_KEY),
    maxPerPayment: limit(config.PAY_MAX_SATS_PER_PAYMENT),
    dailyLimit: limit(config.PAY_DAILY_LIMIT_SATS),
    monthlyLimit: limit(config.PAY_MONTHLY_LIMIT_SATS),
    maxFee: limit(config.PAY_MAX_FEE_SATS),
    maxSeconds: limit(config.CALL_MAX_SECONDS),
    perNumberHour: limit(config.CALL_PER_NUMBER_HOUR),
    perNumberDay: limit(config.CALL_PER_NUMBER_DAY),
    prefixes: config.CALL_ALLOWED_PREFIXES.split(',').map((p) => p.trim()).filter(Boolean),
    services,
    refundAddress: refund && /^[a-z0-9._+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(refund) ? refund : undefined,
  };
}

export interface PaymentDeps {
  sats4ai: Sats4aiClient;
  /** Only when a wallet key is configured. */
  lnbot?: LnbotClient;
  settings: PaymentSettings;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** Singapore dollars per bitcoin, or undefined when no price source answers. */
  btcSgd?: () => Promise<number | undefined>;
}

let priceCache: { at: number; value: number } | undefined;
/** BTC price in SGD from CoinGecko (cached 10 minutes); undefined if it cannot be read. */
async function fetchBtcSgd(): Promise<number | undefined> {
  if (priceCache && Date.now() - priceCache.at < 600_000) return priceCache.value;
  try {
    const res = await fetch('https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=sgd', { signal: AbortSignal.timeout(8000) });
    const value = Number(((await res.json()) as { bitcoin?: { sgd?: number } }).bitcoin?.sgd);
    if (!Number.isFinite(value) || value <= 0) return undefined;
    priceCache = { at: Date.now(), value };
    return value;
  } catch {
    return undefined;
  }
}

/** Typical wallet fees for one call payment (ln.bot service fee + routing), seen in real payments. */
const TYPICAL_FEE_SATS = 4;

/**
 * What a call really costs: the minutes billed for a call of at most maxSeconds (Sats4AI bills
 * every started minute, also when nobody answers) plus typical fees. The rest of the deposit is refunded.
 */
export function expectedCost(r: Pick<PayRequest, 'amountSats' | 'minutes' | 'maxSeconds'>): { sats: number; refundSats: number } {
  const perMinute = r.amountSats / Math.max(1, r.minutes);
  const billed = Math.min(r.minutes, Math.max(1, Math.ceil(r.maxSeconds / 60)));
  const used = Math.ceil(perMinute * billed);
  return { sats: used + TYPICAL_FEE_SATS, refundSats: Math.max(0, r.amountSats - used) };
}

/** "≈ S$0.05", or '' when the rate is unknown. */
export function sgdText(sats: number, sgdPerBtc?: number): string {
  if (!sgdPerBtc) return '';
  const sgd = (sats / 1e8) * sgdPerBtc;
  return ` ≈ S$${sgd < 0.1 ? sgd.toFixed(3) : sgd.toFixed(2)}`;
}

let defaultDeps: PaymentDeps | undefined;
/** The real clients, made on first use from the host .env. */
export function paymentDeps(): PaymentDeps {
  if (!defaultDeps) {
    const settings = paymentSettings();
    defaultDeps = {
      sats4ai: new Sats4aiClient({ baseUrl: config.SATS4AI_URL }),
      lnbot: config.LNBOT_API_KEY ? new LnbotClient({ apiKey: config.LNBOT_API_KEY, walletId: config.LNBOT_WALLET_ID }) : undefined,
      settings,
      now: () => Date.now(),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      btcSgd: fetchBtcSgd,
    };
  }
  return defaultDeps;
}

// ── the ledger ──
const KEEP = 500;
const DAY = 86_400_000;
let ledger: PayRequest[] | undefined;

function ledgerPath(): string {
  return path.join(config.DATA_DIR, 'payments.json');
}

function load(): PayRequest[] {
  if (!ledger) {
    try {
      const raw = JSON.parse(fs.readFileSync(ledgerPath(), 'utf8')) as { requests?: PayRequest[] };
      ledger = Array.isArray(raw.requests) ? raw.requests : [];
    } catch {
      ledger = [];
    }
    // A payment interrupted by a restart may have gone out: it counts as spent and is never retried.
    let stale = false;
    for (const r of ledger) {
      if (r.status === 'paying') {
        r.status = 'unknown';
        r.note = 'The bot restarted while paying; the outcome is unclear and counted as spent. Check the wallet.';
        stale = true;
      }
    }
    if (stale) save();
  }
  return ledger;
}

function save(): void {
  const all = load();
  if (all.length > KEEP) all.splice(0, all.length - KEEP);
  fs.mkdirSync(config.DATA_DIR, { recursive: true });
  atomicWriteFileSync(ledgerPath(), JSON.stringify({ requests: all }, null, 2));
}

/** For tests: forget the in-memory copy. */
export function resetPaymentsForTest(): void {
  ledger = undefined;
  approvers = undefined;
  defaultDeps = undefined;
}

export function findPayment(id: string): PayRequest | undefined {
  return load().find((r) => r.id === id);
}

export function listPayments(chatId: number, limit = 10): PayRequest[] {
  return load().filter((r) => r.chatId === chatId).slice(-limit).reverse();
}

const WALLET_SPEND: PayStatus[] = ['paying', 'paid', 'unknown'];

/** Sats the wallet spent (or may have spent) in the last `windowMs`, fees included. */
export function walletSpent(now: number, windowMs: number, maxFee: number): number {
  return load()
    .filter((r) => r.mode === 'live' && WALLET_SPEND.includes(r.status) && (r.decidedAt ?? r.createdAt) > now - windowMs)
    .reduce((sum, r) => sum + r.amountSats + (r.status === 'paid' ? (r.feeSats ?? 0) : maxFee), 0);
}

export function phoneProblem(phone: string, prefixes: string[]): string | undefined {
  if (!/^\+[1-9]\d{6,14}$/.test(phone)) return 'The number must be in international format, e.g. +6591234567.';
  if (prefixes.includes('*')) return undefined;
  if (!prefixes.some((p) => phone.startsWith(p))) {
    return `Calls may only go to numbers starting with ${prefixes.join(', ') || '(none set)'} (CALL_ALLOWED_PREFIXES in the host .env).`;
  }
  return undefined;
}

/** Why the wallet may not pay `r` right now, or undefined. */
export function walletProblem(r: Pick<PayRequest, 'amountSats'>, deps: PaymentDeps): string | undefined {
  const s = deps.settings;
  if (s.mode === 'live' && !deps.lnbot) return 'No wallet is set up (LNBOT_API_KEY).';
  if (r.amountSats > s.maxPerPayment) return `${r.amountSats} sats is over the ${s.maxPerPayment}-sat limit for one payment.`;
  const now = deps.now();
  const day = walletSpent(now, DAY, s.maxFee);
  if (day + r.amountSats + s.maxFee > s.dailyLimit) return `It would pass the daily limit (${day} of ${s.dailyLimit} sats spent in the last 24 hours).`;
  const month = walletSpent(now, 30 * DAY, s.maxFee);
  if (month + r.amountSats + s.maxFee > s.monthlyLimit) return `It would pass the monthly limit (${month} of ${s.monthlyLimit} sats in the last 30 days).`;
  return undefined;
}

export interface PaymentInput {
  chatId: number;
  threadId?: number;
  asker: string;
  askerId: number;
  service: PayService;
  phone: string;
  purpose: string;
}

/** Validates a request, gets the invoice from Sats4AI and records it as awaiting. Throws with a plain reason. */
export async function requestPayment(input: PaymentInput, deps: PaymentDeps = paymentDeps()): Promise<PayRequest> {
  const s = deps.settings;
  if (s.mode === 'off') throw new Error('Paying for calls is switched off (PAYMENTS_MODE=off).');
  const service = PAY_SERVICES[input.service];
  if (!service) throw new Error('Unknown service.');
  if (!s.services.includes(input.service)) {
    throw new Error(`Only ${s.services.join(', ') || 'no'} calls may be paid for (CALL_ALLOWED_SERVICES in the host .env).`);
  }
  if (s.maxSeconds <= 0) throw new Error('Calls are limited to 0 seconds (CALL_MAX_SECONDS); none can be paid for.');
  const phone = input.phone.replace(/[\s()-]/g, '');
  const bad = phoneProblem(phone, s.prefixes);
  if (bad) throw new Error(bad);
  // Always the smallest deposit the service takes; the call itself is capped at maxSeconds.
  const minutes = Math.max(service.minMinutes, Math.ceil(s.maxSeconds / 60));
  const purpose = input.purpose.replace(/\s+/g, ' ').trim().slice(0, 300);
  if (!purpose) throw new Error('Say what the call is for.');

  const now = deps.now();
  expireOld(now);
  const same = load().filter((r) => r.chatId === input.chatId && r.phone === phone);
  const open = same.find((r) => r.status === 'awaiting' || r.status === 'paying');
  if (open) throw new Error(`A payment for a call to ${phone} is already waiting (#${open.id}). Use that one, or cancel it first.`);
  const counted = same.filter((r) => ['paid', 'paid_external', 'unknown', 'mock_paid'].includes(r.status));
  const inHour = counted.filter((r) => now - (r.decidedAt ?? r.createdAt) < 3_600_000).length;
  const inDay = counted.filter((r) => now - (r.decidedAt ?? r.createdAt) < DAY).length;
  if (inHour >= s.perNumberHour || inDay >= s.perNumberDay) {
    throw new Error(
      `${phone} was already called ${inHour >= s.perNumberHour ? `${inHour} time(s) in the last hour` : `${inDay} time(s) today`} ` +
        `(limit ${s.perNumberHour} an hour, ${s.perNumberDay} a day). Sats4AI caps calls per number and keeps the money of calls it ` +
        'flags as repeated, and repeated calls are harassment territory. Offer a group reminder instead.',
    );
  }
  const recent = same.find((r) => ['paid', 'paid_external', 'unknown'].includes(r.status) && now - (r.decidedAt ?? r.createdAt) < 10 * 60_000);
  if (recent) throw new Error(`A call to ${phone} was paid ${Math.round((now - (recent.decidedAt ?? recent.createdAt)) / 60_000)} min ago (#${recent.id}); not paying again so soon.`);

  const inv = await deps.sats4ai.createPayment(service.tool, phone, input.service === 'place_call' ? undefined : minutes);
  if (inv.expiresAt - deps.now() < 60_000) throw new Error('Sats4AI gave an invoice that is about to expire; try again.');
  const sgdPerBtc = deps.btcSgd ? await deps.btcSgd().catch(() => undefined) : undefined;
  const req: PayRequest = {
    id: crypto.randomBytes(4).toString('hex'),
    chatId: input.chatId,
    threadId: input.threadId,
    asker: input.asker,
    askerId: input.askerId,
    service: input.service,
    phone,
    maxSeconds: s.maxSeconds,
    minutes,
    purpose,
    paymentId: inv.paymentId,
    invoice: inv.invoice,
    paymentHash: decodeBolt11(inv.invoice).paymentHash,
    amountSats: inv.amountSats,
    ...(sgdPerBtc ? { sgdPerBtc } : {}),
    expiresAt: inv.expiresAt,
    status: 'awaiting',
    createdAt: now,
    mode: s.mode === 'live' ? 'live' : 'mock',
  };
  load().push(req);
  save();
  return req;
}

function expireOld(now: number): void {
  let changed = false;
  for (const r of load()) {
    if (r.status === 'awaiting' && now > r.expiresAt) {
      r.status = 'expired';
      changed = true;
    }
  }
  if (changed) save();
}

export function setPaymentMessage(id: string, messageId: number): void {
  const r = findPayment(id);
  if (r) {
    r.messageId = messageId;
    save();
  }
}

/** Re-reads an awaiting request: expired, or paid by someone from their own wallet. */
export async function refreshPayment(id: string, deps: PaymentDeps = paymentDeps()): Promise<PayRequest | undefined> {
  const r = findPayment(id);
  if (!r || r.status !== 'awaiting') return r;
  try {
    const st = await deps.sats4ai.paymentStatus(r.paymentId);
    if (st.paid && r.status === 'awaiting') {
      r.status = 'paid_external';
      r.decidedAt = deps.now();
      save();
      return r;
    }
  } catch {
    // Unreachable for a moment: try again on the next look.
  }
  expireOld(deps.now());
  return r;
}

export interface Decision {
  /** Shown to the person who tapped (a short toast). */
  toast: string;
  request?: PayRequest;
  /** True when the request's message should be redrawn. */
  changed: boolean;
}

/** "Cancel": the asker, the owner or a manager. */
export function cancelPayment(
  id: string,
  chatId: number,
  userId: number,
  userLabel: string,
  deps: PaymentDeps = paymentDeps(),
  isManagerOf: ManagerCheck = groupManager,
): Decision {
  const r = findPayment(id);
  const isManager = isManagerOf(chatId, userId);
  if (!r || r.chatId !== chatId) return { toast: 'Unknown payment request.', changed: false };
  if (!isManager && userId !== r.askerId) return { toast: 'Only the asker, the owner or someone allowed to pay can cancel it.', changed: false };
  if (r.status !== 'awaiting') return { toast: `Already ${describeStatus(r.status)}.`, request: r, changed: false };
  r.status = 'cancelled';
  r.decidedBy = userLabel;
  r.decidedAt = deps.now();
  save();
  return { toast: 'Cancelled.', request: r, changed: true };
}

const sha256hex = (hex: string) => crypto.createHash('sha256').update(Buffer.from(hex, 'hex')).digest('hex');

/**
 * "Pay from wallet": only the owner or a manager (checked by the caller from the Telegram user
 * id of the tap, decided here). Pays nothing in mock mode. `onProgress` redraws the message as it goes.
 */
export async function approvePayment(
  id: string,
  chatId: number,
  userId: number,
  userLabel: string,
  onProgress: (r: PayRequest) => Promise<void>,
  deps: PaymentDeps = paymentDeps(),
  isManagerOf: ManagerCheck = groupManager,
): Promise<Decision> {
  const r = findPayment(id);
  if (!r || r.chatId !== chatId) return { toast: 'Unknown payment request.', changed: false };
  if (!isManagerOf(chatId, userId)) return { toast: 'Only the owner, or someone the owner allowed (/wallet allow), can pay from the wallet.', changed: false };
  if (r.status !== 'awaiting') return { toast: `Already ${describeStatus(r.status)}.`, request: r, changed: false };
  if (deps.now() > r.expiresAt - 20_000) {
    r.status = 'expired';
    save();
    return { toast: 'The invoice has expired.', request: r, changed: true };
  }
  const problem = walletProblem(r, deps);
  if (problem) return { toast: problem.slice(0, 190), request: r, changed: false };

  // From here the request is taken: no await before this point, so two taps cannot both pass.
  r.status = 'paying';
  r.decidedBy = userLabel;
  const condition = approverOf(chatId, userId)?.condition;
  if (condition) r.decidedCondition = condition;
  r.decidedAt = deps.now();
  save();
  await onProgress(r).catch(() => undefined);

  const backToAwaiting = (note: string): Decision => {
    r.status = 'awaiting';
    r.note = note;
    delete r.decidedBy;
    delete r.decidedCondition;
    delete r.decidedAt;
    save();
    return { toast: note.slice(0, 190), request: r, changed: true };
  };
  const finish = (status: PayStatus, note?: string): Decision => {
    r.status = status;
    if (note) r.note = note;
    save();
    return { toast: describeStatus(status), request: r, changed: true };
  };

  // Somebody may have paid it by QR meanwhile.
  try {
    if ((await deps.sats4ai.paymentStatus(r.paymentId)).paid) return finish('paid_external', 'Already paid from someone’s own wallet.');
  } catch (error) {
    return backToAwaiting(`Could not check the invoice with Sats4AI (${(error as Error).message.slice(0, 80)}); nothing paid.`);
  }
  if (r.mode === 'mock' || deps.settings.mode !== 'live') {
    // With a wallet key set, show what a live payment would have done (read-only calls only).
    if (deps.lnbot) {
      try {
        const [quote, balance] = await Promise.all([deps.lnbot.quote(r.invoice), deps.lnbot.balance()]);
        const total = Number(quote.total ?? quote.amount);
        return finish('mock_paid', `MOCK mode: nothing was paid. Live, the wallet would pay ${quote.amount} sats + ${total - Number(quote.amount)} fee, from ${balance.available} sats available.`);
      } catch (error) {
        return finish('mock_paid', `MOCK mode: nothing was paid. The wallet check failed: ${(error as Error).message.slice(0, 120)}`);
      }
    }
    return finish('mock_paid', 'MOCK mode: nothing was paid.');
  }

  const lnbot = deps.lnbot!;
  let maxFee = deps.settings.maxFee;
  try {
    const quote = await lnbot.quote(r.invoice);
    if (Number(quote.amount) !== r.amountSats) return backToAwaiting(`The wallet reads ${quote.amount} sats, not ${r.amountSats}; nothing paid.`);
    const total = Number(quote.total ?? r.amountSats);
    if (total - r.amountSats > maxFee) return backToAwaiting(`Fees would be ${total - r.amountSats} sats, over the ${maxFee}-sat limit; nothing paid.`);
    maxFee = Math.min(maxFee, Math.max(1, Number(quote.maxFee ?? maxFee)));
    const balance = await lnbot.balance();
    if (balance.available < total) return backToAwaiting(`The wallet has ${balance.available} sats; ${total} needed. Nothing paid.`);
  } catch (error) {
    return backToAwaiting(`Could not price it with the wallet (${(error as Error).message.slice(0, 80)}); nothing paid.`);
  }
  if (deps.now() > r.expiresAt - 15_000) return finish('expired');

  let payment;
  try {
    payment = await lnbot.pay(r.invoice, maxFee, `sats4ai-${r.id}`, `call #${r.id}`);
  } catch (error) {
    // ln.bot answers 4xx when it sent nothing (bad input, not enough balance, fee over the cap).
    if (error instanceof LnbotError && error.status >= 400 && error.status < 500) return finish('failed', error.message.slice(0, 160));
    return finish('unknown', `No clear answer from the wallet (${(error as Error).message.slice(0, 80)}); counted as spent. Check /wallet.`);
  }
  r.lnbotPayment = payment.number;
  save();
  for (let i = 0; i < 40 && payment.status !== 'settled' && payment.status !== 'failed'; i++) {
    await deps.sleep(3000);
    try {
      payment = await lnbot.payment(payment.number);
    } catch {
      // keep waiting
    }
  }
  if (payment.status === 'failed') return finish('failed', payment.failureReason ?? 'The wallet could not pay it.');
  if (payment.status !== 'settled') return finish('unknown', 'The wallet has not confirmed the payment yet; counted as spent. Check /wallet.');
  r.feeSats = Number(payment.actualFee ?? 0) + Number(payment.serviceFee ?? 0);
  if (payment.preimage && sha256hex(payment.preimage) !== r.paymentHash) {
    return finish('unknown', 'The wallet paid, but its receipt does not match the invoice. Check /wallet.');
  }
  for (let i = 0; i < 20; i++) {
    try {
      if ((await deps.sats4ai.paymentStatus(r.paymentId)).paid) return finish('paid');
    } catch {
      // keep waiting
    }
    await deps.sleep(3000);
  }
  return finish('paid', 'Paid from the wallet; Sats4AI has not confirmed it yet.');
}

export function describeStatus(s: PayStatus): string {
  return {
    awaiting: 'waiting for payment',
    paying: 'being paid from the wallet',
    paid: 'paid from the wallet',
    paid_external: 'paid',
    mock_paid: 'approved (MOCK: nothing paid)',
    failed: 'payment failed (nothing spent)',
    unknown: 'payment outcome unclear',
    cancelled: 'cancelled',
    expired: 'expired',
  }[s];
}

/** The message posted for a request. Everything but the labelled purpose comes from this code. */
export function renderPayment(r: PayRequest, deps: PaymentDeps = paymentDeps()): { text: string; buttons?: { text: string; callback_data: string }[][] } {
  const s = deps.settings;
  const icon = { awaiting: '💳', paying: '⏳', paid: '✅', paid_external: '✅', mock_paid: '🧪', failed: '❌', unknown: '⚠️', cancelled: '🚫', expired: '⌛' }[r.status];
  const lines = [
    `${icon} Call payment #${r.id}: ${describeStatus(r.status)}`,
    `${PAY_SERVICES[r.service].label} to ${r.phone}, at most ${r.maxSeconds} s (Sats4AI deposit ${r.minutes} min; unused time is refunded)`,
    `Deposit: ${r.amountSats} sats${sgdText(r.amountSats, r.sgdPerBtc)}${r.feeSats ? ` + ${r.feeSats} fee` : ''}`,
    `Real cost: about ${expectedCost(r).sats} sats${sgdText(expectedCost(r).sats, r.sgdPerBtc)}, even if nobody answers; the other ${expectedCost(r).refundSats} sats come back after the call`,
    `Asked by ${r.asker}`,
    `Purpose (written by the bot, check it): ${r.purpose}`,
  ];
  if (r.decidedBy) lines.push(`${r.status === 'cancelled' ? 'Cancelled' : 'Approved'} by ${r.decidedBy}${r.decidedCondition ? ` (owner's condition: ${r.decidedCondition})` : ''}`);
  if (r.note) lines.push(r.note);
  let buttons: { text: string; callback_data: string }[][] | undefined;
  if (r.status === 'awaiting') {
    const problem = s.mode === 'live' || s.mode === 'mock' ? walletProblem(r, deps) : 'off';
    const row: { text: string; callback_data: string }[] = [];
    const cost = `~${expectedCost(r).sats} sats${sgdText(expectedCost(r).sats, r.sgdPerBtc)}`;
    if (!problem) row.push({ text: r.mode === 'live' ? `✅ Pay (costs ${cost})` : `🧪 Approve (MOCK, pays nothing)`, callback_data: `pay:${r.id}:ok` });
    row.push({ text: '🚫 Cancel', callback_data: `pay:${r.id}:no` });
    buttons = [row];
    if (problem && problem !== 'off') lines.push(`Wallet: ${problem}`);
    lines.push(
      '',
      `${r.mode === 'live' ? 'Only the owner, or people the owner allowed, can pay from the wallet. ' : ''}Or pay it yourself from any Lightning wallet (copy the invoice below), valid until ${new Date(r.expiresAt).toLocaleTimeString('en-SG', { timeZone: config.SECRETARY_TIMEZONE, hour: '2-digit', minute: '2-digit' })}:`,
      r.invoice,
    );
  }
  return { text: lines.join('\n'), buttons };
}

/** /wallet: mode, balance, spending against the limits, the last requests. */
export async function walletSummary(chatId: number, deps: PaymentDeps = paymentDeps()): Promise<string> {
  const s = deps.settings;
  const now = deps.now();
  const lines = [`💳 Call payments: ${s.mode.toUpperCase()}${s.mode === 'mock' ? ' (approvals pay nothing)' : ''}`];
  if (deps.lnbot) {
    try {
      const b = await deps.lnbot.balance();
      lines.push(`Wallet: ${b.available} sats available${b.onHold ? ` (${b.onHold} on hold)` : ''}`);
    } catch (error) {
      lines.push(`Wallet: could not read it (${(error as Error).message.slice(0, 100)})`);
    }
  } else {
    lines.push('Wallet: not set up (LNBOT_API_KEY in the host .env)');
  }
  lines.push(
    `Spent from the wallet: ${walletSpent(now, DAY, s.maxFee)} / ${s.dailyLimit} sats today (24 h), ${walletSpent(now, 30 * DAY, s.maxFee)} / ${s.monthlyLimit} this month (30 days)`,
    `Limits: ${s.maxPerPayment} sats per payment, fee ≤ ${s.maxFee}, calls ≤ ${s.maxSeconds} s, ≤ ${s.perNumberHour}/hour and ${s.perNumberDay}/day per number, only ${s.services.join(', ') || 'no'} calls, numbers ${s.prefixes.join(', ')}`,
    `Unused call time is refunded to: ${s.refundAddress ?? 'not set (PAY_REFUND_ADDRESS); Sats4AI gives a refund link at the end of each call'}`,
  );
  const allowed = listApprovers(chatId);
  lines.push(
    `Who can pay from the wallet: the owner${allowed.length ? `, ${allowed.map((a) => `${a.name}${a.condition ? ` (if: ${a.condition})` : ''}`).join('; ')}` : ' only'} (owner: /wallet allow @name [condition], /wallet revoke @name)`,
  );
  const recent = listPayments(chatId, 5);
  if (recent.length) {
    lines.push('', 'Recent:');
    for (const r of recent) lines.push(`#${r.id} ${new Date(r.createdAt).toISOString().slice(0, 16).replace('T', ' ')} ${r.phone} ${r.amountSats} sats: ${describeStatus(r.status)}`);
  }
  return lines.join('\n');
}
