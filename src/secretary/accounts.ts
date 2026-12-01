/**
 * The Claude accounts the secretary runs on: CLAUDE_CODE_OAUTH_TOKEN, plus CLAUDE_CODE_OAUTH_TOKEN_2
 * up to _9 when set (in .env, never in chat). Each run starts on the account with the most room
 * left in its plan windows; one at its 5-hour or weekly limit is skipped until that resets.
 * Readings come from the runs themselves (plan-limits.ts), so nothing is fetched.
 */

import { accountLoad, limitedUntil, localWhen, recordLimitReached } from './plan-limits.js';

export interface ClaudeAccount {
  /** 1 for CLAUDE_CODE_OAUTH_TOKEN, n for CLAUDE_CODE_OAUTH_TOKEN_n. */
  index: number;
  /** Unset for account 1 when the machine's own Claude login is used. */
  token?: string;
}

const EXTRA_TOKEN = /^CLAUDE_CODE_OAUTH_TOKEN_([2-9])$/;

export function claudeAccounts(env: NodeJS.ProcessEnv = process.env): ClaudeAccount[] {
  const accounts: ClaudeAccount[] = [{ index: 1, token: env.CLAUDE_CODE_OAUTH_TOKEN?.trim() || undefined }];
  for (const [key, value] of Object.entries(env)) {
    const match = EXTRA_TOKEN.exec(key);
    if (match && value?.trim()) accounts.push({ index: Number(match[1]), token: value.trim() });
  }
  return accounts.sort((a, b) => a.index - b.index);
}

/**
 * The account to start a run on: of those not at a limit (and not in `skip`), the emptiest, the
 * lower number on a tie. Undefined when every account is at a limit.
 */
export function pickAccount(skip: ReadonlySet<number> = new Set(), now = Date.now(), env: NodeJS.ProcessEnv = process.env): ClaudeAccount | undefined {
  const usable = claudeAccounts(env).filter((account) => !skip.has(account.index) && limitedUntil(account.index, now) === undefined);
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
