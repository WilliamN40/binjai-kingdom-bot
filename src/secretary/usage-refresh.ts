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
 *
 * Warm-up (Parvez, manager, 4 Dec 2026, msg 36528): a Claude window only starts on a request, and
 * an idle account saves nothing up, so leaving an account idle after a reset only loses time.
 * Every WARMUP_CHECK_MIN minutes, each account whose weekly or 5-hour window is not running (it
 * reset, or it was never used) and that is not at a limit gets the same tiny Haiku request, which
 * starts both windows and brings their readings back. If a warm-up does not bring a running window
 * back, that account is not tried again for WARMUP_RETRY_MIN. SECRETARY_ACCOUNT_WARMUP=false
 * turns it off.
 */

import { claudeAccounts, type ClaudeAccount } from './accounts.js';
import { checkAccount } from './account-check.js';
import { config } from '../config.js';
import { familyOf, lastReadingAt, limitedUntil, openWindow, recordRateLimit, type ModelWeekInfo } from './plan-limits.js';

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
  const modelWeeks = usageBodyModelWeeks(body as Record<string, unknown>);
  if (!Object.keys(windows).length && !modelWeeks.length) return undefined;
  return { ...(Object.keys(windows).length ? { unifiedWindows: windows } : {}), ...(modelWeeks.length ? { modelWeeks } : {}) };
}

/**
 * The per-model weeks in the usage endpoint's body (see plan-limits.ts "Per-model weekly limits"):
 * `limits[]` rows of kind 'weekly_scoped' with scope.model.display_name, percent 0..100 and
 * resets_at; and the older top-level seven_day_opus / seven_day_sonnet ({utilization 0..100,
 * resets_at}) when no row names that model. Shares come back as 0..1, resets as Unix seconds.
 */
export function usageBodyModelWeeks(body: Record<string, unknown>): ModelWeekInfo[] {
  const out = new Map<string, ModelWeekInfo>();
  const add = (name: string, percent: unknown, resetsAt: unknown) => {
    const family = familyOf(name);
    if (!family || out.has(family)) return;
    const p = typeof percent === 'number' && Number.isFinite(percent) ? Math.max(0, percent) / 100 : undefined;
    const reset = typeof resetsAt === 'string' ? Date.parse(resetsAt) : NaN;
    if (p === undefined && Number.isNaN(reset)) return;
    out.set(family, {
      name,
      utilization: p,
      resetsAt: Number.isNaN(reset) ? undefined : Math.floor(reset / 1000),
      status: p !== undefined && p >= 1 ? 'rejected' : 'allowed',
    });
  };
  const rows = Array.isArray(body.limits) ? body.limits : [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const r = row as Record<string, unknown>;
    const scope = r.scope as { model?: { display_name?: unknown } | null } | null | undefined;
    const name = scope?.model?.display_name;
    if (r.kind !== 'weekly_scoped' || typeof name !== 'string' || !name.trim()) continue;
    add(name.trim(), r.percent, r.resets_at);
  }
  for (const [key, name] of [['seven_day_opus', 'Opus'], ['seven_day_sonnet', 'Sonnet']] as const) {
    const w = body[key] as Record<string, unknown> | null | undefined;
    if (w && typeof w === 'object') add(name, w.utilization, w.resets_at);
  }
  return [...out.values()];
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

/** How often the warm-up looks for accounts whose windows have reset. */
export const WARMUP_CHECK_MIN = 5;
/** After a warm-up that did not bring a running window back, wait this long before the next try. */
export const WARMUP_RETRY_MIN = 180;

const lastWarm = new Map<number, number>();

/** Which of `account`'s windows are not running now. */
function idleWindows(index: number, now: number): string[] {
  return (['seven_day', 'five_hour'] as const).filter((w) => openWindow(index, w, now).resetsAt === undefined);
}

/**
 * One warm-up pass: every account (not at a limit) with a window not running gets one tiny Haiku
 * request, which starts it. Returns what it did per account it touched.
 */
export async function warmUpAccounts(deps: Omit<RefreshDeps, 'fetchImpl'> = {}): Promise<Record<number, string>> {
  const now = deps.now ?? Date.now();
  // Real time that passed during the probes is added to `now` (not the wall clock itself), so a
  // caller that passes its own `now` (tests) gets the same answer at any time of day.
  const startedAt = Date.now();
  const done: Record<number, string> = {};
  for (const account of deps.accounts ?? claudeAccounts()) {
    const idle = idleWindows(account.index, now);
    if (!idle.length) continue;
    if (limitedUntil(account.index, now) !== undefined) continue;
    const last = lastWarm.get(account.index);
    if (last !== undefined && now - last < WARMUP_RETRY_MIN * 60_000) continue;
    lastWarm.set(account.index, now);
    try {
      await (deps.probe ?? ((index: number) => checkAccount(index)))(account.index);
      const still = idleWindows(account.index, now + Math.max(0, Date.now() - startedAt));
      // Both windows running again: the next reset may be warmed up as soon as it comes.
      if (!still.length) lastWarm.delete(account.index);
      done[account.index] = `warmed (${idle.join(' + ')})${still.length ? `; still no reading for ${still.join(' + ')}` : ''}`;
    } catch (error) {
      done[account.index] = 'warm-up failed';
      console.warn(`[Usage] Warm-up of account ${account.index} failed: ${(error as Error).message}`);
    }
  }
  return done;
}

/** For tests. */
export function resetRefreshState(): void {
  refusedUntil.clear();
  lastProbe.clear();
  lastWarm.clear();
}

let timer: ReturnType<typeof setInterval> | undefined;
let warmTimer: ReturnType<typeof setInterval> | undefined;

/** Starts the warm-up checks (first after two minutes). Does nothing when switched off. */
export function startAccountWarmup(on = config.SECRETARY_ACCOUNT_WARMUP): void {
  if (!on || warmTimer) return;
  let busy = false;
  const pass = async () => {
    if (busy) return;
    busy = true;
    try {
      const done = Object.entries(await warmUpAccounts());
      if (done.length) console.log(`[Usage] Warm-up: ${done.map(([i, how]) => `account ${i} ${how}`).join(', ')}`);
    } catch (error) {
      console.warn('[Usage] Warm-up failed:', (error as Error).message);
    } finally {
      busy = false;
    }
  };
  setTimeout(() => void pass(), 120_000).unref?.();
  warmTimer = setInterval(() => void pass(), WARMUP_CHECK_MIN * 60_000);
  warmTimer.unref?.();
}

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
