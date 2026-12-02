/**
 * The Claude accounts the secretary runs on: CLAUDE_CODE_OAUTH_TOKEN, plus CLAUDE_CODE_OAUTH_TOKEN_2
 * up to _9, from .env; the owner or a manager can replace any of them from chat with
 * "/secret CLAUDE_TOKEN_<n> <token>" (kept in DATA_DIR/claude-accounts.json, apart from the
 * group's own secrets, so it never reaches the workspace).
 *
 * Which one a run starts on, to get the most hours out of them all (see pickAccount): weekly
 * allowance left over at an account's weekly reset is lost, so the account whose week resets
 * soonest is used first, like food that expires first; each is used until it is 90% full in its
 * 5-hour or weekly window, so one drains while the others stay fresh (and its token can be
 * swapped in time). One at a limit is skipped until it resets. Readings come from the runs
 * themselves (plan-limits.ts), so nothing is fetched.
 */

import * as fs from 'fs';
import * as path from 'path';
import { config } from '../config.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { accountLoad, forgetAccountReadings, limitedUntil, localWhen, openWindow, recordLimitReached } from './plan-limits.js';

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

/**
 * The account to start a run on (not at a limit, not in `skip`):
 * 1. of those under FILL_UP_TO in both their 5-hour and weekly windows, the one whose week resets
 *    soonest: what is left of its week is lost at that reset, while the others keep theirs. An
 *    account with no weekly reading yet comes after those with one, and the lower number wins a
 *    tie, so a fresh token waits as the reserve;
 * 2. when every account is fuller than that, the emptiest.
 * Undefined when every account is at a limit.
 */
export function pickAccount(skip: ReadonlySet<number> = new Set(), now = Date.now(), env: NodeJS.ProcessEnv = process.env): ClaudeAccount | undefined {
  const usable = claudeAccounts(env).filter((account) => !skip.has(account.index) && limitedUntil(account.index, now) === undefined);
  const roomy = usable.filter(
    (account) => openWindow(account.index, 'five_hour', now).used < FILL_UP_TO && openWindow(account.index, 'seven_day', now).used < FILL_UP_TO,
  );
  if (roomy.length) {
    const weekEnds = (account: ClaudeAccount) => openWindow(account.index, 'seven_day', now).resetsAt ?? Number.POSITIVE_INFINITY;
    return roomy.sort((a, b) => weekEnds(a) - weekEnds(b) || a.index - b.index)[0];
  }
  return usable.sort((a, b) => accountLoad(a.index, now) - accountLoad(b.index, now) || a.index - b.index)[0];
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
  ) {
    super(message);
  }
}

/** Marks `account` as at its limit for a while when only the error text said so. */
export function noteLimitHit(account: number, now = Date.now()): void {
  // The event normally says when it resets; without it, try again in 15 minutes.
  recordLimitReached(account, now + 15 * 60_000);
}

/** What to tell people when no account has room. */
export function allLimitedMessage(now = Date.now()): string {
  const back = firstAccountBack(now);
  return `All of the bot's Claude usage is used up for now${back ? `; it is back ${localWhen(back)}` : ''}. Ask again then${back ? '' : ' in a while'}.`;
}
