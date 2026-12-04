/**
 * Keeps every Claude account's plan-limit reading fresh, so the account picker (accounts.ts) does
 * not balance on numbers days old: an account no run has used lately only reported its windows the
 * last time it ran.
 *
 * Every SECRETARY_ACCOUNT_USAGE_REFRESH_MIN minutes (default 30; 0 = off), each account whose
 * newest reading is older than that is read again:
 * 1. from Claude's usage endpoint (GET /api/oauth/usage, what Claude Code's own /usage reads): a
 *    plain read that costs no usage. Tokens made with `claude setup-token` may lack the scope it
 *    needs; a refusal (401/403) is remembered for a day and logged once;
 * 2. else, at most every PROBE_EVERY_MIN minutes per account and only while its week is already
 *    running, with the smallest possible request (account-check.ts: one Haiku turn, "Reply with
 *    exactly: OK"), whose rate_limit_event brings both windows back. That costs a sliver of the
 *    5-hour window, and on an idle account it starts a 5-hour window (a request starts one).
 * Never throws; percentages and reset times only.
 */

import { claudeAccounts, type ClaudeAccount } from './accounts.js';
import { checkAccount } from './account-check.js';
import { config } from '../config.js';
import { lastReadingAt, openWindow, recordRateLimit } from './plan-limits.js';

const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
/** A fallback probe spends a little usage, so it runs far less often than the free read. */
export const PROBE_EVERY_MIN = 180;

type Fetch = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<{ status: number; json: () => Promise<unknown> }>;

/** Turns the usage endpoint's body into the rate_limit_event shape plan-limits.ts keeps. */
export function usageBodyToInfo(body: unknown): Record<string, unknown> | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const windows: Record<string, unknown> = {};
  for (const name of ['five_hour', 'seven_day'] as const) {
    const w = (body as Record<string, unknown>)[name] as Record<string, unknown> | null | undefined;
    if (!w || typeof w !== 'object') continue;
    const percent = typeof w.utilization === 'number' && Number.isFinite(w.utilization) ? w.utilization : undefined;
    const reset = typeof w.resets_at === 'string' ? Date.parse(w.resets_at) : NaN;
    if (percent === undefined && Number.isNaN(reset)) continue;
    // The endpoint gives percent (0..100); the readings keep a share (0..1).
    const utilization = percent === undefined ? undefined : Math.max(0, percent) / 100;
    windows[name] = {
      utilization,
      resetsAt: Number.isNaN(reset) ? undefined : Math.floor(reset / 1000),
      status: utilization !== undefined && utilization >= 1 ? 'rejected' : 'allowed',
    };
  }
  return Object.keys(windows).length ? { unifiedWindows: windows } : undefined;
}

export type EndpointResult = { ok: true } | { ok: false; refused: boolean; why: string };

/** Reads one account's windows from the usage endpoint and records them. */
export async function readUsageEndpoint(account: ClaudeAccount, fetchImpl: Fetch = fetch as unknown as Fetch, now = () => new Date()): Promise<EndpointResult> {
  if (!account.token) return { ok: false, refused: true, why: 'no token (machine login)' };
  try {
    const response = await fetchImpl(USAGE_URL, {
      headers: { Authorization: `Bearer ${account.token}`, 'anthropic-beta': 'oauth-2025-04-20', 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status === 401 || response.status === 403) return { ok: false, refused: true, why: `HTTP ${response.status}` };
    if (response.status !== 200) return { ok: false, refused: false, why: `HTTP ${response.status}` };
    const info = usageBodyToInfo(await response.json());
    if (!info) return { ok: false, refused: false, why: 'no windows in the answer' };
    recordRateLimit(info, now(), account.index);
    return { ok: true };
  } catch (error) {
    return { ok: false, refused: false, why: (error as Error).message };
  }
}

/** Accounts whose usage endpoint refused the token, until when (ms). */
const refusedUntil = new Map<number, number>();
const lastProbe = new Map<number, number>();

export interface RefreshDeps {
  fetchImpl?: Fetch;
  probe?: (index: number) => Promise<unknown>;
  accounts?: ClaudeAccount[];
  now?: number;
}

/** One refresh pass over the accounts whose readings are older than `everyMin`. Returns what it did per account. */
export async function refreshStaleReadings(everyMin: number, deps: RefreshDeps = {}): Promise<Record<number, string>> {
  const now = deps.now ?? Date.now();
  const done: Record<number, string> = {};
  for (const account of deps.accounts ?? claudeAccounts()) {
    const seen = lastReadingAt(account.index);
    if (seen !== undefined && now - seen < everyMin * 60_000) continue;
    if ((refusedUntil.get(account.index) ?? 0) <= now) {
      const result = await readUsageEndpoint(account, deps.fetchImpl, () => new Date(now));
      if (result.ok) {
        done[account.index] = 'endpoint';
        continue;
      }
      if (result.refused) {
        if (!refusedUntil.has(account.index)) console.log(`[Usage] Claude's usage endpoint refused account ${account.index} (${result.why}); using a small probe for it instead`);
        refusedUntil.set(account.index, now + 24 * 3600_000);
      } else {
        console.warn(`[Usage] Could not read account ${account.index} from the usage endpoint: ${result.why}`);
      }
    }
    if (now - (lastProbe.get(account.index) ?? 0) < PROBE_EVERY_MIN * 60_000) continue;
    if (seen !== undefined && now - seen < PROBE_EVERY_MIN * 60_000) continue;
    // A request starts a new window on an account whose week is over (Claude windows start at the
    // first request), which would set its weekly clock running while nobody uses it. So only an
    // account whose week is already running is probed; one that reset just waits for its next run.
    if (openWindow(account.index, 'seven_day', now).resetsAt === undefined) {
      done[account.index] = 'skipped (week not running)';
      continue;
    }
    lastProbe.set(account.index, now);
    try {
      await (deps.probe ?? ((index: number) => checkAccount(index)))(account.index);
      done[account.index] = 'probe';
    } catch (error) {
      console.warn(`[Usage] Probe of account ${account.index} failed: ${(error as Error).message}`);
    }
  }
  return done;
}

/** For tests. */
export function resetRefreshState(): void {
  refusedUntil.clear();
  lastProbe.clear();
}

let timer: ReturnType<typeof setInterval> | undefined;

/** Starts the periodic refresh (first pass after a minute). Does nothing when switched off. */
export function startUsageRefresh(everyMin = config.SECRETARY_ACCOUNT_USAGE_REFRESH_MIN): void {
  if (!everyMin || everyMin <= 0 || timer) return;
  let busy = false;
  const pass = async () => {
    if (busy) return;
    busy = true;
    try {
      const done = await refreshStaleReadings(everyMin);
      const list = Object.entries(done);
      if (list.length) console.log(`[Usage] Refreshed readings: ${list.map(([i, how]) => `account ${i} (${how})`).join(', ')}`);
    } catch (error) {
      console.warn('[Usage] Refresh failed:', (error as Error).message);
    } finally {
      busy = false;
    }
  };
  setTimeout(() => void pass(), 60_000).unref?.();
  timer = setInterval(() => void pass(), everyMin * 60_000);
  timer.unref?.();
}
