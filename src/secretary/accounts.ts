/**
 * The Claude accounts the secretary runs on: CLAUDE_CODE_OAUTH_TOKEN, plus CLAUDE_CODE_OAUTH_TOKEN_2
 * up to _9, from .env; the owner or a manager can replace any of them from chat with
 * "/secret CLAUDE_TOKEN_<n> <token>" (kept in DATA_DIR/claude-accounts.json, apart from the
 * group's own secrets, so it never reaches the workspace).
 *
 * Which one a run starts on, to get the most hours out of them all (see explainPick): weekly
 * allowance left over at an account's weekly reset is lost, so each account's weekly use is kept
 * near its projection (the share of its week that has passed), the one furthest behind first;
 * within that band short answers drain the account whose week resets soonest and big runs spread
 * over the accounts with the most 5-hour room. Running runs hold an estimated share of their
 * account so runs starting together do not pile onto one. One at a limit is skipped until it
 * resets. Readings come from the runs themselves and from Claude's usage endpoint (plan-limits.ts,
 * usage-refresh.ts).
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

/**
 * How far `account`'s weekly use is from its projected use, in percentage points: projected =
 * the share of its week that has passed (day 3 of 7 = 43%). Negative = behind (allowance that
 * may be lost at the reset), positive = ahead. Undefined without a weekly reading.
 */
export function weeklyPace(account: number, now = Date.now()): number | undefined {
  const week = openWindow(account, 'seven_day', now);
  if (week.resetsAt === undefined) return undefined;
  const elapsed = Math.min(1, Math.max(0, 1 - (week.resetsAt - now) / WEEK_MS));
  return (week.used - elapsed) * 100;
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
 * Room: an account is roomy while its 5-hour use, plus what running runs hold of it, plus this
 * run's own share, and its weekly use are under FILL_UP_TO.
 *
 * Weekly balance (owner/manager rule, 4 Dec 2026): each account's weekly use should stay within
 * SECRETARY_ACCOUNT_WEEKLY_BAND (default 20) percentage points of its projected use, the share of
 * its week that has passed. So an account that just reset is expected near 0%, and one about to
 * reset is expected near 100%: what is left there is lost at the reset, so it is used first.
 * - Any roomy account more than the band BEHIND its projection: the one furthest behind (for a
 *   big run, the one with the fewest big runs on it first, so parallel agents still spread).
 * - Otherwise accounts more than the band AHEAD are avoided, and of the rest:
 *   - a short answer (small model) takes the one whose week resets soonest (an unknown week goes
 *     last, the lower number wins a tie, so a fresh token waits as the reserve);
 *   - a big run (job, scheduled task, Opus/Fable) takes the account with the fewest big runs on it
 *     now (parallel agents spread over the accounts), then a Max plan, then the most 5-hour room.
 * When no account is roomy: the emptiest. Undefined when every account is at a limit.
 */
export function explainPick(
  skip: ReadonlySet<number> = new Set(),
  now = Date.now(),
  env: NodeJS.ProcessEnv = process.env,
  need: RunNeed = {},
): AccountPick | undefined {
  const plans = accountPlans();
  const band = Number.isFinite(config.SECRETARY_ACCOUNT_WEEKLY_BAND) ? config.SECRETARY_ACCOUNT_WEEKLY_BAND : 20;
  const big = isBigRun(need);
  const usable = claudeAccounts(env).filter((account) => !skip.has(account.index) && limitedUntil(account.index, now) === undefined);
  const fiveUsed = (a: ClaudeAccount) => openWindow(a.index, 'five_hour', now).used + heldShare(a.index);
  const roomy = usable.filter(
    (a) => fiveUsed(a) + runShare(a.index, need, plans) <= FILL_UP_TO && openWindow(a.index, 'seven_day', now).used < FILL_UP_TO,
  );
  if (!roomy.length) {
    const load = (a: ClaudeAccount) => Math.max(accountLoad(a.index, now), fiveUsed(a));
    const account = usable.sort((a, b) => load(a) - load(b) || a.index - b.index)[0];
    return account && { account, why: `every account is past ${pct(FILL_UP_TO)}: the emptiest (${pct(load(account))})` };
  }
  const pace = new Map(roomy.map((a) => [a.index, weeklyPace(a.index, now)]));
  const paceOf = (a: ClaudeAccount) => pace.get(a.index);
  const describe = (a: ClaudeAccount) => {
    const p = paceOf(a);
    return `week ${pct(openWindow(a.index, 'seven_day', now).used)}${p === undefined ? ', no weekly reading' : ` (${pp(p)} vs projected)`}, 5h ${pct(fiveUsed(a))}`;
  };

  const behind = roomy.filter((a) => (paceOf(a) ?? 0) < -band);
  if (behind.length) {
    // Big runs still spread: of the accounts behind, the one with the fewest big runs on it now.
    const account = behind.sort((a, b) => (big ? runsOn(a.index, true) - runsOn(b.index, true) : 0) || paceOf(a)! - paceOf(b)! || a.index - b.index)[0];
    const others = big ? runsOn(account.index, true) : 0;
    return {
      account,
      why: `${big && others ? `${others} big run(s) here already, fewest of the accounts behind; ` : ''}furthest behind its projected weekly use, by more than ${band} pp: ${describe(account)}`,
    };
  }
  const inBand = roomy.filter((a) => (paceOf(a) ?? 0) <= band);
  const pool = inBand.length ? inBand : roomy;
  const note = inBand.length < roomy.length ? `; skipped ${roomy.length - inBand.length} account(s) more than ${band} pp ahead` : '';

  if (big) {
    const room = (a: ClaudeAccount) => (1 - fiveUsed(a)) * planWeight(a.index, plans);
    const account = pool.sort(
      (a, b) =>
        runsOn(a.index, true) - runsOn(b.index, true) ||
        planWeight(b.index, plans) - planWeight(a.index, plans) ||
        room(b) - room(a) ||
        a.index - b.index,
    )[0];
    const others = runsOn(account.index, true);
    return {
      account,
      why: `big run: ${others ? `${others} other big run(s) here, fewest of all` : 'no other big run here'}, ${plans[account.index] ?? 'plan not set'}, most 5-hour room (${describe(account)})${note}`,
    };
  }
  const weekEnds = (a: ClaudeAccount) => openWindow(a.index, 'seven_day', now).resetsAt ?? Number.POSITIVE_INFINITY;
  const account = pool.sort((a, b) => weekEnds(a) - weekEnds(b) || a.index - b.index)[0];
  const ends = weekEnds(account);
  return {
    account,
    why: `${Number.isFinite(ends) ? `week resets soonest (${localWhen(ends)})` : 'no weekly reading yet, lowest number'}, within ${band} pp of projected: ${describe(account)}${note}`,
  };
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
 * The 5-hour use (0..1, with what running runs hold) of the account a new background job would
 * start on now, which is the account with the most room for one across all accounts; undefined
 * when none has room. For the job gate (capacity.ts).
 */
export function jobAccountUse(now = Date.now(), env: NodeJS.ProcessEnv = process.env): number | undefined {
  const account = pickAccount(new Set(), now, env, { kind: 'job' });
  return account ? openWindow(account.index, 'five_hour', now).used + heldShare(account.index) : undefined;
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
