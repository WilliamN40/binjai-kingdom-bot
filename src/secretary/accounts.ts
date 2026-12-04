/**
 * The Claude accounts the secretary runs on: CLAUDE_CODE_OAUTH_TOKEN, plus CLAUDE_CODE_OAUTH_TOKEN_2
 * up to _9, from .env; the owner or a manager can replace any of them from chat with
 * "/secret CLAUDE_TOKEN_<n> <token>" (kept in DATA_DIR/claude-accounts.json, apart from the
 * group's own secrets, so it never reaches the workspace).
 *
 * Which one a run starts on (see explainPick): a Claude week only starts on an account's first
 * request, so allowance is lost only when a started week reaches its reset with usage left. Runs
 * go to accounts whose week is running ("awake"), the one projected to leave the most unused at
 * its reset first; an idle ("asleep") account is woken only when no awake one has room, and the
 * warm-up in usage-refresh.ts restarts every account's windows right after they reset. Running
 * runs hold an estimated share of their account so runs starting together spread over the awake
 * accounts. One at a limit is skipped until it resets. Readings come from the runs themselves and
 * from Claude's usage endpoint (plan-limits.ts, usage-refresh.ts).
 */

import * as fs from 'fs';
import * as path from 'path';
import { config } from '../config.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { MODEL_WEEK_SHARE_ESTIMATE, accountLoad, forgetAccountReadings, limitedUntil, localWhen, modelWeekView, openWindow, recordLimitReached, weekHistory, type ModelWeekView } from './plan-limits.js';

/** How full an account may get before runs move on to the next one. */
export const FILL_UP_TO = 0.9;

interface StoredToken {
  token: string;
  setBy: string;
  setAt: string;
}

function storePath(): string {
  return path.join(config.DATA_DIR, 'claude-accounts.json');
}

function readStore(): Record<string, StoredToken> {
  try {
    return JSON.parse(fs.readFileSync(storePath(), 'utf8')) as Record<string, StoredToken>;
  } catch {
    return {};
  }
}

function writeStore(store: Record<string, StoredToken>): void {
  fs.mkdirSync(config.DATA_DIR, { recursive: true });
  atomicWriteFileSync(storePath(), JSON.stringify(store, null, 2), { mode: 0o600 });
}

/** What a Claude subscription token looks like (from `claude setup-token`). */
const OAUTH_TOKEN = /^sk-ant-oat\d{2}-[A-Za-z0-9_-]{40,}$/;

/** The secret names that set a Claude account from chat: CLAUDE_TOKEN_1 .. CLAUDE_TOKEN_99. */
export function claudeTokenSlot(name: string): number | undefined {
  const match = /^CLAUDE_TOKEN_([1-9]\d?)$/i.exec(name.trim());
  return match ? Number(match[1]) : undefined;
}

/**
 * Replaces (or adds) account `index`'s token. Its old readings are dropped: it is a new account.
 * Returns what was stored there before, so a token that turns out not to work can be put back.
 */
export function setAccountToken(index: number, token: string, setBy: string, now = new Date()): StoredToken | undefined {
  const value = token.trim();
  if (!OAUTH_TOKEN.test(value)) {
    throw new Error('That does not look like a Claude token. It starts with sk-ant-oat01- (make one with `claude setup-token` on a computer logged in to that Claude account).');
  }
  const store = readStore();
  const before = store[index];
  writeStore({ ...store, [index]: { token: value, setBy, setAt: now.toISOString() } });
  forgetAccountReadings(index);
  // A new token can be a different kind of account: its old plan label no longer holds.
  if (accountPlans()[index] && store[index]?.token !== value) setAccountPlan(index, undefined);
  return before;
}

/**
 * Puts back what setAccountToken replaced (or empties the slot when nothing was there), but only
 * while `failed` is still the slot's token: a newer replacement made meanwhile is left alone.
 * Returns whether it put anything back.
 */
export function restoreAccountToken(index: number, before: StoredToken | undefined, failed: string): boolean {
  const store = readStore();
  if (store[index]?.token !== failed.trim()) return false;
  if (before) store[index] = before;
  else delete store[index];
  writeStore(store);
  forgetAccountReadings(index);
  return true;
}

// ── Plan labels ("Pro", "Max 5x"): what kind of subscription each account is ────────────────

function plansPath(): string {
  return path.join(config.DATA_DIR, 'claude-account-plans.json');
}

/** The plan label of each account that has one (set with /secret CLAUDE_PLAN_<n> <plan>). */
export function accountPlans(): Record<number, string> {
  try {
    const raw = JSON.parse(fs.readFileSync(plansPath(), 'utf8')) as Record<string, unknown>;
    return Object.fromEntries(Object.entries(raw).filter(([, v]) => typeof v === 'string' && v).map(([k, v]) => [Number(k), v as string]));
  } catch {
    return {};
  }
}

/** The secret names that label an account's plan from chat: CLAUDE_PLAN_1 .. CLAUDE_PLAN_99. */
export function claudePlanSlot(name: string): number | undefined {
  const match = /^CLAUDE_PLAN_([1-9]\d?)$/i.exec(name.trim());
  return match ? Number(match[1]) : undefined;
}

/** "pro" → "Pro", "max 20x" / "max20x" → "Max 20x", "team" → "Team"; anything else is kept as typed. */
export function normalizePlan(plan: string): string {
  const text = plan.trim().replace(/\s+/g, ' ');
  if (!text) throw new Error('Give the plan, e.g. /secret CLAUDE_PLAN_3 Pro (or Max 5x, Max 20x, Team).');
  if (text.length > 24) throw new Error('Keep the plan label short (24 characters at most), e.g. Pro or Max 20x.');
  const known = /^(pro|max|team|enterprise|ultra)\s*(\d+x)?$/i.exec(text);
  if (known) return `${known[1][0].toUpperCase()}${known[1].slice(1).toLowerCase()}${known[2] ? ` ${known[2].toLowerCase()}` : ''}`;
  return text;
}

/** Sets (or, with undefined, clears) account `index`'s plan label. Returns the label stored. */
export function setAccountPlan(index: number, plan: string | undefined): string | undefined {
  const plans: Record<number, string> = accountPlans();
  const label = plan === undefined ? undefined : normalizePlan(plan);
  if (label) plans[index] = label;
  else delete plans[index];
  fs.mkdirSync(config.DATA_DIR, { recursive: true });
  atomicWriteFileSync(plansPath(), JSON.stringify(plans, null, 2), { mode: 0o600 });
  return label;
}

/**
 * The owner's plan labels, given in chat instead of ten /secret CLAUDE_PLAN_<n> messages
 * (William, 2 Dec 2026, msg 33784: accounts 1 and 2 are Max, 3 to 10 are Pro).
 */
export const PLAN_SEED: { id: string; plans: Record<number, string> } = {
  id: '2026-12-02-william',
  plans: { 1: 'Max', 2: 'Max', 3: 'Pro', 4: 'Pro', 5: 'Pro', 6: 'Pro', 7: 'Pro', 8: 'Pro', 9: 'Pro', 10: 'Pro' },
};

/**
 * Applies a plan seed once: fills in accounts that have no label yet, never overwrites one set
 * with /secret, and remembers the seed's id so a label cleared later is not brought back.
 * Returns the accounts it labelled.
 */
export function seedAccountPlans(seed = PLAN_SEED): number[] {
  const marker = path.join(config.DATA_DIR, 'claude-account-plans.seeded');
  let done: string[] = [];
  try {
    done = fs.readFileSync(marker, 'utf8').split('\n').filter(Boolean);
  } catch {
    // never seeded
  }
  if (done.includes(seed.id)) return [];
  const plans = accountPlans();
  const added = Object.entries(seed.plans)
    .map(([k, v]) => [Number(k), normalizePlan(v)] as const)
    .filter(([index]) => !plans[index]);
  for (const [index, label] of added) plans[index] = label;
  fs.mkdirSync(config.DATA_DIR, { recursive: true });
  if (added.length) atomicWriteFileSync(plansPath(), JSON.stringify(plans, null, 2), { mode: 0o600 });
  fs.writeFileSync(marker, [...done, seed.id].join('\n') + '\n', { mode: 0o600 });
  return added.map(([index]) => index);
}

/** Removes a token set from chat; the account falls back to its .env token, if any. */
export function unsetAccountToken(index: number): boolean {
  const store = readStore();
  if (!store[index]) return false;
  delete store[index];
  writeStore(store);
  forgetAccountReadings(index);
  return true;
}

/** Who last set each account's token from chat, for listings (never the token). */
export function accountTokenInfo(): Record<number, { setBy: string; setAt: string }> {
  return Object.fromEntries(Object.entries(readStore()).map(([index, t]) => [Number(index), { setBy: t.setBy, setAt: t.setAt }]));
}

export interface ClaudeAccount {
  /** 1 for CLAUDE_CODE_OAUTH_TOKEN, n for CLAUDE_CODE_OAUTH_TOKEN_n. */
  index: number;
  /** Unset for account 1 when the machine's own Claude login is used. */
  token?: string;
}

const EXTRA_TOKEN = /^CLAUDE_CODE_OAUTH_TOKEN_([2-9]|[1-9]\d)$/;

export function claudeAccounts(env: NodeJS.ProcessEnv = process.env): ClaudeAccount[] {
  const tokens = new Map<number, string | undefined>([[1, env.CLAUDE_CODE_OAUTH_TOKEN?.trim() || undefined]]);
  for (const [key, value] of Object.entries(env)) {
    const match = EXTRA_TOKEN.exec(key);
    if (match && value?.trim()) tokens.set(Number(match[1]), value.trim());
  }
  // A token set from chat replaces the one from .env.
  for (const [index, stored] of Object.entries(readStore())) {
    if (stored?.token) tokens.set(Number(index), stored.token);
  }
  return [...tokens].map(([index, token]) => ({ index, token })).sort((a, b) => a.index - b.index);
}

// ── Picking the account a run starts on ─────────────────────────────

/** What kind of run asks for an account: the kind and model decide how much room it needs. */
export interface RunNeed {
  kind?: 'answer' | 'task' | 'job';
  /** The model id the run uses (haiku, opus, fable...). */
  model?: string;
}

/** Background jobs, scheduled tasks and every run on a large model (Opus, Fable): long, heavy runs. */
export function isBigRun(need: RunNeed = {}): boolean {
  if (need.kind === 'job' || need.kind === 'task') return true;
  return !!need.model && !/haiku/i.test(need.model);
}

/**
 * How many Pro accounts' worth of usage an account's plan holds: Max 20x = 20, Max (5x or not
 * stated) = 5, anything else (Pro, Team, no label) = 1.
 */
export function planWeight(index: number, plans: Record<number, string> = accountPlans()): number {
  const plan = plans[index] ?? '';
  if (/max/i.test(plan)) return /20\s*x/i.test(plan) ? 20 : 5;
  return 1;
}

/**
 * The estimated share of an account's 5-hour window a run will use, held for it while it runs so
 * runs starting at the same moment spread over the accounts instead of piling onto one (the
 * readings only catch up once each run has reported). On a Pro account: 15% for a job, task or
 * Opus/Fable run, 2% for a short small-model answer; a Max account holds the same amount of usage
 * as a smaller share of its larger window.
 */
export function runShare(index: number, need: RunNeed = {}, plans?: Record<number, string>): number {
  return (isBigRun(need) ? 0.15 : 0.02) / planWeight(index, plans);
}

interface Hold {
  account: number;
  share: number;
  big: boolean;
}

const holds = new Map<number, Hold>();
let nextHold = 1;

/** Holds `need`'s estimated share of `account` while a run uses it; call the returned function when it ends. */
export function holdAccount(account: number, need: RunNeed = {}): () => void {
  const id = nextHold++;
  holds.set(id, { account, share: runShare(account, need), big: isBigRun(need) });
  return () => {
    holds.delete(id);
  };
}

/** The 5-hour share held by runs now running on `account`. */
export function heldShare(account: number): number {
  let total = 0;
  for (const h of holds.values()) if (h.account === account) total += h.share;
  return total;
}

/** How many runs (all, or only big ones) are running on `account` now. */
export function runsOn(account: number, bigOnly = false): number {
  let n = 0;
  for (const h of holds.values()) if (h.account === account && (!bigOnly || h.big)) n++;
  return n;
}

/** For tests: drop every hold. */
export function clearHolds(): void {
  holds.clear();
}

const WEEK_MS = 7 * 86_400_000;
const HOUR_MS = 3_600_000;

/**
 * How far `account`'s weekly use is from its projected use, in percentage points: projected =
 * the share of its week that has passed (day 3 of 7 = 43%). Negative = behind, positive = ahead.
 * Undefined without a weekly reading. Only used when SECRETARY_ACCOUNT_WEEKLY_BAND is switched on.
 */
export function weeklyPace(account: number, now = Date.now()): number | undefined {
  const week = openWindow(account, 'seven_day', now);
  if (week.resetsAt === undefined) return undefined;
  const elapsed = Math.min(1, Math.max(0, 1 - (week.resetsAt - now) / WEEK_MS));
  return (week.used - elapsed) * 100;
}

/**
 * Whether `account`'s week is running ("awake"): a weekly reading whose reset is still ahead.
 * A Claude week only starts on an account's first request, so an account that is not awake
 * (never used, or its week ended with no request since) loses nothing while it waits.
 */
export function isAwake(account: number, now = Date.now()): boolean {
  return openWindow(account, 'seven_day', now).resetsAt !== undefined;
}

/** Readings must span at least this long before a rate is trusted (one busy hour is not a pace). */
export const MIN_RATE_HOURS = 6;

/**
 * `account`'s own rate of weekly use (share per hour) over the last 24 hours of its current week,
 * from the weekly readings kept in plan-limits.ts; undefined unless those readings span at least
 * MIN_RATE_HOURS (a week that began within the 24 hours began at 0%, which counts as a reading).
 */
export function ownWeeklyRate(account: number, now = Date.now()): number | undefined {
  const week = openWindow(account, 'seven_day', now);
  if (week.resetsAt === undefined) return undefined;
  const since = now - 24 * HOUR_MS;
  const samples = weekHistory(account).filter((s) => s.r * 1000 === week.resetsAt && s.t >= since && s.t <= now);
  const weekStart = week.resetsAt - WEEK_MS;
  if (weekStart >= since && weekStart < now) samples.unshift({ t: weekStart, u: 0, r: week.resetsAt / 1000 });
  if (samples.length < 2) return undefined;
  const first = samples[0];
  const last = samples[samples.length - 1];
  const hours = (now - first.t) / HOUR_MS;
  if (hours < MIN_RATE_HOURS) return undefined;
  return Math.max(0, last.u - first.u) / hours;
}

/**
 * `account`'s average rate over its whole current week: use so far ÷ hours since the week began
 * (a week begins at 0%). Undefined for a week younger than MIN_RATE_HOURS, whose first burst
 * would make it look like it uses everything (a new week at 2% after one hour ≈ "full by reset").
 */
export function weekAverageRate(account: number, now = Date.now()): number | undefined {
  const week = openWindow(account, 'seven_day', now);
  if (week.resetsAt === undefined) return undefined;
  const ran = (now - (week.resetsAt - WEEK_MS)) / HOUR_MS;
  if (ran < MIN_RATE_HOURS) return undefined;
  return week.used / ran;
}

/**
 * The whole bot's rate of weekly use over the last 7 days, in Pro accounts' worth of weekly
 * allowance per hour (a Max account's share counts 5 times), from every account's readings kept
 * since. While those cover less than 6 hours (just after a deploy), from the readings now: each
 * awake account's use so far divided by the hours its week has run (weeks under MIN_RATE_HOURS
 * old left out).
 */
export function groupWeeklyRate(now = Date.now(), plans: Record<number, string> = accountPlans(), env: NodeJS.ProcessEnv = process.env): number {
  const since = now - WEEK_MS;
  let used = 0;
  let earliest = now;
  for (const [account, list] of Object.entries(weekHistory())) {
    const samples = list.filter((s) => s.t >= since && s.t <= now);
    if (!samples.length) continue;
    earliest = Math.min(earliest, samples[0].t);
    for (let i = 1; i < samples.length; i++) {
      // Within one week: how much it rose. A new week started at 0%.
      const rise = samples[i].r === samples[i - 1].r ? samples[i].u - samples[i - 1].u : samples[i].u;
      used += Math.max(0, rise) * planWeight(Number(account), plans);
    }
  }
  const hours = (now - earliest) / HOUR_MS;
  if (hours >= 6) return used / hours;
  let rate = 0;
  for (const account of claudeAccounts(env)) {
    const week = openWindow(account.index, 'seven_day', now);
    if (week.resetsAt === undefined) continue;
    const ran = (now - (week.resetsAt - WEEK_MS)) / HOUR_MS;
    if (ran < MIN_RATE_HOURS) continue; // a fresh week's first burst is not a pace
    rate += (week.used * planWeight(account.index, plans)) / ran;
  }
  return rate;
}

export interface Leftover {
  /** Weekly allowance projected to be unused at the reset, 0..1 of the account's own week. */
  share: number;
  /** The same in Pro accounts' worth (a Max account counts 5 times): what is ranked. */
  units: number;
  /** Where the rate came from. */
  rate: 'own 24 h' | 'own week' | 'bot 7 d' | 'none';
  resetsAt: number;
  /**
   * `units` ÷ hours to the reset (at least 1): how fast that leftover must be used before it
   * expires. What is ranked: the allowance that runs out soonest is used first, so the most of
   * every account's week turns into work (earliest deadline first).
   */
  perHour: number;
}

/**
 * What an awake account is projected to have left of its week at the reset, at the rate it is
 * being used: (1 − used) − rate × hours to the reset, floored at 0. The rate is the account's own
 * over the last 24 h (readings spanning ≥ MIN_RATE_HOURS), else its average over its whole week
 * (week ≥ MIN_RATE_HOURS old), else the bot's overall rate of the last 7 days split over the awake
 * accounts (by plan size). Undefined for an account that is not awake.
 */
export function projectedLeftover(
  account: number,
  now = Date.now(),
  awake: readonly number[] = [],
  plans: Record<number, string> = accountPlans(),
  env: NodeJS.ProcessEnv = process.env,
): Leftover | undefined {
  const week = openWindow(account, 'seven_day', now);
  if (week.resetsAt === undefined) return undefined;
  const hours = Math.max(0, (week.resetsAt - now) / HOUR_MS);
  let rate = ownWeeklyRate(account, now);
  let source: Leftover['rate'] = 'own 24 h';
  if (rate === undefined) {
    rate = weekAverageRate(account, now);
    source = 'own week';
  }
  if (rate === undefined) {
    const weights = (awake.length ? awake : [account]).reduce((sum, a) => sum + planWeight(a, plans), 0);
    const bot = groupWeeklyRate(now, plans, env);
    rate = bot > 0 && weights > 0 ? bot / weights : 0;
    source = bot > 0 ? 'bot 7 d' : 'none';
  }
  const share = Math.max(0, 1 - week.used - rate * hours);
  const units = share * planWeight(account, plans);
  return { share, units, rate: source, resetsAt: week.resetsAt, perHour: units / Math.max(1, hours) };
}

/** What a run on a model with a week of its own (Fable...) has left of that week on an account. */
export interface ModelRoom extends ModelWeekView {
  /** Room left in that week, in Pro accounts' worth of WEEKLY allowance (the model week's size is an estimate: see MODEL_WEEK_SHARE_ESTIMATE). */
  units: number;
  /** Full for this model: a real reading at FILL_UP_TO or at its limit; an estimate (an upper bound) only at 100%. */
  full: boolean;
}

/**
 * `account`'s room in `model`'s own week, or undefined for a model without one (see
 * plan-limits.ts "Per-model weekly limits"). A real reading is used when there is one; with none,
 * the owner's rule of thumb (Fable week = ½ of the weekly allowance) gives an ESTIMATE, marked
 * `estimated` and shown as "est." in /usage. The model week's size relative to the whole week is
 * also only known from that rule (1 for a model without one).
 */
export function modelRoom(account: number, model: string | undefined, now = Date.now(), plans: Record<number, string> = accountPlans()): ModelRoom | undefined {
  const view = modelWeekView(account, model, now);
  if (!view) return undefined;
  const size = MODEL_WEEK_SHARE_ESTIMATE[view.family] ?? 1;
  const full = view.rejected || (view.estimated ? view.used >= 1 : view.used >= FILL_UP_TO);
  return { ...view, full, units: Math.max(0, 1 - view.used) * size * planWeight(account, plans) };
}

/**
 * What is ranked for a run on a model with a week of its own: the smaller of the account's
 * projected weekly leftover and the room left in that model's week, against the reset of the one
 * that binds, so the allowance that expires soonest is still used first (owner's rule, 4 Dec).
 * Other runs keep the weekly leftover as it is.
 */
export function rankLeftover(left: Leftover, room: ModelRoom | undefined, now = Date.now()): Leftover & { byModel?: boolean } {
  if (!room || room.units >= left.units) return left;
  const resetsAt = room.resetsAt ?? left.resetsAt;
  const hours = Math.max(1, (resetsAt - now) / HOUR_MS);
  return { ...left, units: room.units, resetsAt, perHour: room.units / hours, byModel: true };
}

export interface AccountPick {
  account: ClaudeAccount;
  /** Why this one, for logs and /usage. */
  why: string;
}

const pct = (v: number) => `${Math.round(v * 100)}%`;
const pp = (v: number) => `${v >= 0 ? '+' : ''}${Math.round(v)} pp`;

/**
 * The account to start a run on (not at a limit, not in `skip`), and why.
 *
 * Owner's rule (William, 4 Dec 2026, msgs 36520/36522): a Claude week only starts on an account's
 * first request, so allowance is only lost when a STARTED week reaches its reset with usage left.
 * The picker keeps the sum of that loss as small as it can:
 * 1. Awake accounts (week running) first, and of those the one whose projected leftover must be
 *    used fastest before it expires: leftover (projectedLeftover, in Pro accounts' worth so a Max
 *    weighs 5×) ÷ hours to its reset (William, 4 Dec 2026, msgs 36800/36802: get the most work out
 *    of the allowance). A tie goes to the week that resets sooner, then the lower number.
 * 2. Room: an account is roomy while its 5-hour use, plus what running runs hold of it, plus this
 *    run's own share, and its weekly use are under FILL_UP_TO.
 * 3. Big runs (jobs, scheduled tasks, Opus/Fable): of the roomy awake accounts, the one with the
 *    fewest big runs on it now (parallel agents spread), then the most leftover, then a Max plan.
 * 4. An asleep account is woken only when no awake account has room: a Pro when the awake ones
 *    only lack 5-hour room for now, a Max when they are out of weekly room (or none is awake).
 *    (With the warm-up in usage-refresh.ts every account is normally awake; this is the fallback.)
 * 5. When nothing is roomy: the emptiest. Undefined when every account is at a limit.
 * SECRETARY_ACCOUNT_WEEKLY_BAND (default 0 = off) switches Parvez's band back on, among awake
 * accounts only: one more than the band behind its projected use goes first, one more than the
 * band ahead waits while another awake account has room.
 */
export function explainPick(
  skip: ReadonlySet<number> = new Set(),
  now = Date.now(),
  env: NodeJS.ProcessEnv = process.env,
  need: RunNeed = {},
): AccountPick | undefined {
  const plans = accountPlans();
  const band = Number.isFinite(config.SECRETARY_ACCOUNT_WEEKLY_BAND) && config.SECRETARY_ACCOUNT_WEEKLY_BAND > 0 ? config.SECRETARY_ACCOUNT_WEEKLY_BAND : 0;
  const big = isBigRun(need);
  const all = claudeAccounts(env).filter((account) => !skip.has(account.index));
  // This run's model's own week (Fable...) per account, when the model has one.
  const rooms = new Map(all.map((a) => [a.index, modelRoom(a.index, need.model, now, plans)]));
  // At a limit, at the limit of this run's model's own week, or parked for this run's model (a
  // model limit no reading showed: PR #46's backstop).
  const usable = all.filter(
    (account) => limitedUntil(account.index, now) === undefined && !rooms.get(account.index)?.rejected && modelParkedUntil(account.index, need.model, now) === undefined,
  );
  const fiveUsed = (a: ClaudeAccount) => openWindow(a.index, 'five_hour', now).used + heldShare(a.index);
  const weekFull = (a: ClaudeAccount) => openWindow(a.index, 'seven_day', now).used >= FILL_UP_TO;
  const modelFull = (a: ClaudeAccount) => !!rooms.get(a.index)?.full;
  const roomyFor = (a: ClaudeAccount) => fiveUsed(a) + runShare(a.index, need, plans) <= FILL_UP_TO && !weekFull(a) && !modelFull(a);
  const awakeAll = all.filter((a) => isAwake(a.index, now));
  const awakeIds = awakeAll.map((a) => a.index);
  const roomy = usable.filter((a) => isAwake(a.index, now) && roomyFor(a));

  if (roomy.length) {
    const left = new Map(roomy.map((a) => [a.index, rankLeftover(projectedLeftover(a.index, now, awakeIds, plans, env)!, rooms.get(a.index), now)]));
    const units = (a: ClaudeAccount) => left.get(a.index)!.perHour;
    const resets = (a: ClaudeAccount) => left.get(a.index)!.resetsAt;
    const describe = (a: ClaudeAccount) => {
      const l = left.get(a.index)!;
      const room = rooms.get(a.index);
      const modelWeek = room ? `, ${room.name} week ${room.estimated ? '~' : ''}${pct(room.used)}${room.estimated ? ' est.' : ''}${l.byModel ? ' (binding)' : ''}` : '';
      return `awake, leftover ~${pct(l.share)} at reset (${localWhen(l.resetsAt)}; rate: ${l.rate}; ${(l.perHour * 100).toFixed(2)} pp/h to use it), week ${pct(openWindow(a.index, 'seven_day', now).used)}${modelWeek}, 5h ${pct(fiveUsed(a))}${plans[a.index] ? `, ${plans[a.index]}` : ''}`;
    };
    let pool = roomy;
    let note = '';
    if (band) {
      const pace = (a: ClaudeAccount) => weeklyPace(a.index, now) ?? 0;
      const behind = roomy.filter((a) => pace(a) < -band);
      const inBand = roomy.filter((a) => pace(a) <= band);
      if (behind.length) {
        pool = behind;
        note = `; band ${band} pp on: ${pp(pace(behind.sort((a, b) => pace(a) - pace(b))[0]))} vs projected, behind`;
      } else if (inBand.length && inBand.length < roomy.length) {
        pool = inBand;
        note = `; band ${band} pp on: skipped ${roomy.length - inBand.length} awake account(s) ahead`;
      }
    }
    if (big) {
      const account = [...pool].sort(
        (a, b) =>
          runsOn(a.index, true) - runsOn(b.index, true) ||
          units(b) - units(a) ||
          planWeight(b.index, plans) - planWeight(a.index, plans) ||
          resets(a) - resets(b) ||
          a.index - b.index,
      )[0];
      const others = runsOn(account.index, true);
      return { account, why: `big run${others ? ` (${others} other big run(s) here, fewest of the awake)` : ''}: ${describe(account)}${note}` };
    }
    const account = [...pool].sort((a, b) => units(b) - units(a) || resets(a) - resets(b) || a.index - b.index)[0];
    return { account, why: `${describe(account)}${note}` };
  }

  // No awake account has room: wake one, if any is asleep.
  const asleep = usable.filter((a) => !isAwake(a.index, now) && roomyFor(a));
  if (asleep.length) {
    // Out of weekly room = an awake account at its weekly fill line (or its weekly limit).
    const weeklyShort = !awakeAll.length || awakeAll.some(weekFull);
    const wantMax = weeklyShort;
    const isMax = (a: ClaudeAccount) => planWeight(a.index, plans) > 1;
    const account = [...asleep].sort((a, b) => Number(isMax(b) === wantMax) - Number(isMax(a) === wantMax) || a.index - b.index)[0];
    const kind = isMax(account) ? 'Max' : plans[account.index] ? plans[account.index] : 'plan not set';
    const reason = !awakeAll.length ? 'no account awake' : weeklyShort ? 'awake ones out of weekly room' : 'no 5h room on awake';
    return { account, why: `woke ${kind} (account ${account.index}): ${reason}` };
  }

  if (!usable.length) return undefined;
  const load = (a: ClaudeAccount) => Math.max(accountLoad(a.index, now), fiveUsed(a));
  const account = [...usable].sort((a, b) => load(a) - load(b) || a.index - b.index)[0];
  return { account, why: `every account is past ${pct(FILL_UP_TO)}: the emptiest (${pct(load(account))})` };
}

/** The account to start a run on; see explainPick. */
export function pickAccount(
  skip: ReadonlySet<number> = new Set(),
  now = Date.now(),
  env: NodeJS.ProcessEnv = process.env,
  need: RunNeed = {},
): ClaudeAccount | undefined {
  return explainPick(skip, now, env, need)?.account;
}

/** The last picks made for runs, newest last, for /usage. */
const recentPicks: Array<{ at: number; account: number; kind: string; why: string }> = [];

/**
 * Picks the account for a run, holds its share until the returned release is called, and logs
 * why. Undefined when every account is at a limit.
 */
export function startOnAccount(
  skip: ReadonlySet<number>,
  need: RunNeed,
  label = '',
  now = Date.now(),
  env: NodeJS.ProcessEnv = process.env,
): { account: ClaudeAccount; why: string; release: () => void } | undefined {
  const pick = explainPick(skip, now, env, need);
  if (!pick) return undefined;
  const release = holdAccount(pick.account.index, need);
  const kind = `${need.kind ?? 'answer'}${need.model ? ` ${need.model.replace(/^claude-/, '')}` : ''}`;
  console.log(`[Accounts] ${label ? `${label}: ` : ''}${kind} → account ${pick.account.index}: ${pick.why}`);
  recentPicks.push({ at: now, account: pick.account.index, kind, why: pick.why });
  while (recentPicks.length > 5) recentPicks.shift();
  return { ...pick, release };
}

/** Lines for /usage text: the last few picks and why. */
export function describeRecentPicks(now = new Date()): string {
  if (!recentPicks.length) return '';
  return [
    'Last account picks (newest last):',
    ...recentPicks.map((p) => `• ${localWhen(p.at, now)} ${p.kind} → account ${p.account}: ${p.why}`),
  ].join('\n');
}

/**
 * For the job gate (capacity.ts): the 5-hour use (0..1, with what running runs hold) of the
 * emptiest awake account that has room for a background job; when no awake account has room,
 * of the account a job would wake (see explainPick). Undefined when no account can take one.
 */
export function jobAccountUse(now = Date.now(), env: NodeJS.ProcessEnv = process.env): number | undefined {
  const need: RunNeed = { kind: 'job' };
  const use = (index: number) => openWindow(index, 'five_hour', now).used + heldShare(index);
  const awake = claudeAccounts(env).filter(
    (a) =>
      limitedUntil(a.index, now) === undefined &&
      isAwake(a.index, now) &&
      openWindow(a.index, 'seven_day', now).used < FILL_UP_TO &&
      use(a.index) + runShare(a.index, need) <= FILL_UP_TO,
  );
  if (awake.length) return Math.min(...awake.map((a) => use(a.index)));
  const account = pickAccount(new Set(), now, env, need);
  return account ? use(account.index) : undefined;
}

export function anyAccountAvailable(now = Date.now()): boolean {
  return pickAccount(new Set(), now) !== undefined;
}

/** When the first account at its limit becomes usable again (ms), if any is limited. */
export function firstAccountBack(now = Date.now(), env: NodeJS.ProcessEnv = process.env): number | undefined {
  const times = claudeAccounts(env)
    .map((account) => limitedUntil(account.index, now))
    .filter((t): t is number => t !== undefined);
  return times.length ? Math.min(...times) : undefined;
}

/**
 * The environment for a Claude subprocess on `account`: its token as CLAUDE_CODE_OAUTH_TOKEN and
 * none of the others, so a run only ever holds the one it uses.
 */
export function accountEnv(base: Record<string, string | undefined>, account: ClaudeAccount): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(base)) {
    if (!EXTRA_TOKEN.test(key)) env[key] = value;
  }
  if (account.token) env.CLAUDE_CODE_OAUTH_TOKEN = account.token;
  return env;
}

/** Claude's words when an account is out of usage ("You've hit your 5-hour limit · resets 3pm (UTC)"). */
const LIMIT_TEXT = /hit your .{0,30}limit|usage limit|limit reached|out of (extra )?usage/i;

export function isLimitText(text: string): boolean {
  return LIMIT_TEXT.test(text);
}

/** A run stopped because its Claude account reached a plan limit. */
export class PlanLimitError extends Error {
  override name = 'PlanLimitError';
  constructor(
    message: string,
    /** The account that hit the limit (0 when none could even be picked). */
    readonly account: number,
    /** The run had already used tools, so repeating it from the start could do things twice. */
    readonly didWork = false,
    /** When the limit that was hit resets (ms), when Claude's limit event said so. */
    readonly resetsAt?: number,
    /** Which limit Claude said it was (five_hour, seven_day, seven_day_opus...), when it said. */
    readonly limitType?: string,
  ) {
    super(message);
  }
}

/** Marks `account` as at its limit for a while when only the error text said so. */
export function noteLimitHit(account: number, now = Date.now()): void {
  // The event normally says when it resets; without it, try again in 15 minutes.
  recordLimitReached(account, now + 15 * 60_000);
}

// ── Accounts parked for one model ──────────────────────────────────

/**
 * An account can be out of one model while its 5-hour and weekly readings still show room: Claude
 * also has per-model weekly limits (the SDK names seven_day_opus and seven_day_sonnet), which the
 * readings do not keep. Seen 4 Dec 2026: a Fable job and its retries hit "usage limit" in their
 * first seconds on accounts the readings showed at 0-3 %, so the picker kept offering them. Such
 * an account is parked for that model family (opus, fable, sonnet, haiku) until the limit's reset
 * when the event said it, else for MODEL_PARK_MS; other models still use it. Kept on disk so a
 * restart does not forget it.
 */
export const MODEL_PARK_MS = 60 * 60_000;
/** A reset further away than this is not believed; the default park is used instead. */
const MODEL_PARK_MAX_MS = 8 * 24 * 3_600_000;

/** The model family of a model id: claude-fable-5-2 → fable. Undefined for no model. */
export function modelFamily(model?: string): string | undefined {
  if (!model) return undefined;
  const m = /^([a-z]+)/i.exec(model.replace(/^claude-/i, ''));
  return m ? m[1].toLowerCase() : model.toLowerCase();
}

type ModelParks = Record<string, Record<string, number>>;
let parksCache: ModelParks | null = null;

function parksPath(): string {
  return path.join(config.DATA_DIR, 'model-parks.json');
}

function readParks(): ModelParks {
  if (parksCache) return parksCache;
  try {
    parksCache = JSON.parse(fs.readFileSync(parksPath(), 'utf8')) as ModelParks;
  } catch {
    parksCache = {};
  }
  return parksCache;
}

function writeParks(parks: ModelParks, now: number): void {
  // Expired parks are dropped on each write.
  const kept: ModelParks = {};
  for (const [account, families] of Object.entries(parks)) {
    for (const [family, until] of Object.entries(families)) {
      if (until > now) (kept[account] ??= {})[family] = until;
    }
  }
  parksCache = kept;
  try {
    fs.mkdirSync(config.DATA_DIR, { recursive: true });
    atomicWriteFileSync(parksPath(), JSON.stringify(kept, null, 2));
  } catch (error) {
    console.warn('[Accounts] Could not save the model parks:', (error as Error).message);
  }
}

/** How long to park for: until `resetsAt` (ms) when it is believable, else MODEL_PARK_MS. */
export function modelParkUntil(resetsAt: number | undefined, now = Date.now()): number {
  if (resetsAt !== undefined && resetsAt > now && resetsAt - now <= MODEL_PARK_MAX_MS) return resetsAt;
  return now + MODEL_PARK_MS;
}

/** Parks `account` for `model`'s family until `untilMs`. */
export function parkAccountForModel(account: number, model: string | undefined, untilMs: number, now = Date.now()): void {
  const family = modelFamily(model);
  if (!family || untilMs <= now) return;
  const parks = readParks();
  const here = { ...(parks[account] ?? {}) };
  here[family] = Math.max(here[family] ?? 0, untilMs);
  writeParks({ ...parks, [account]: here }, now);
  console.log(`[Accounts] account ${account} parked for ${family} until ${localWhen(untilMs)}`);
}

/** Until when (ms) `account` is parked for `model`'s family, or undefined. */
export function modelParkedUntil(account: number, model: string | undefined, now = Date.now()): number | undefined {
  const family = modelFamily(model);
  if (!family) return undefined;
  const until = readParks()[account]?.[family];
  return until !== undefined && until > now ? until : undefined;
}

/** Lines for /usage text: accounts parked for a model now. */
export function describeModelParks(now = Date.now()): string {
  const lines: string[] = [];
  for (const [account, families] of Object.entries(readParks())) {
    for (const [family, until] of Object.entries(families)) {
      if (until > now) lines.push(`• account ${account}: no ${family} runs until ${localWhen(until)}`);
    }
  }
  return lines.length ? ['Parked for one model (a model limit the readings do not show):', ...lines].join('\n') : '';
}

/** For tests: forget the parks kept in memory (the file is read again). */
export function clearModelParks(): void {
  parksCache = null;
}

/** What to tell people when no account has room. */
export function allLimitedMessage(now = Date.now()): string {
  const back = firstAccountBack(now);
  return `All of the bot's Claude usage is used up for now${back ? `; it is back ${localWhen(back)}` : ''}. Ask again then${back ? '' : ' in a while'}.`;
}

// ── Carrying a run over to another account ──────────────────────────

/** A run moves to another account at most this often after its account ran out partway. */
export const MAX_ACCOUNT_SWITCHES = 2;

/** One step a run took: a tool call (name and a short copy of its input) or something it said. */
export type RunStep = { tool: string; input: string } | { said: string };

/**
 * What a run that moves to another account is told: the run cannot be resumed there (sessions are
 * not kept), so it starts again with this record of what the first account's run already did.
 */
export function accountHandoverNote(from: number, steps: readonly RunStep[]): string {
  const lines = steps.map((s) => ('tool' in s ? `- called ${s.tool} ${s.input}` : `- said: ${s.said.replace(/\s+/g, ' ')}`));
  return (
    `You are continuing a run that was cut off because Claude account ${from} ran out of usage partway; you are on another account now. ` +
    'Nothing from that run was posted as its final answer, but its tool calls DID happen: messages it sent, files it wrote and anything it changed are real. ' +
    'Here is what it did, oldest first (inputs shortened):\n' +
    (lines.length ? lines.join('\n') : '- (no record of its steps)') +
    '\nDo not repeat anything that sends, posts or changes something unless you checked it did not happen (group_activity, the recent messages, the workspace). Carry on from where it stopped and finish the task.'
  );
}
