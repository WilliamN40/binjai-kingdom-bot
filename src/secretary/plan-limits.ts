/**
 * The Claude subscription's usage windows (the 5-hour session limit and the weekly limit), as
 * the Claude Agent SDK reports them in `rate_limit_event` messages during runs. Nothing is
 * fetched: the latest reading per Claude account is kept in DATA_DIR/plan-limits.json, shown by
 * /usage, and used to pick the account a run starts on (see accounts.ts).
 *
 * The documented part of the event is status / resetsAt / utilization for one window. The CLI
 * also sends `unifiedWindows` with both windows (seen with Claude Code 2.1.332); that part is
 * undocumented, so it is read when present and the documented form is the fallback.
 */

import * as fs from 'fs';
import * as path from 'path';
import { config } from '../config.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';

export type WindowName = 'five_hour' | 'seven_day';

export interface PlanWindow {
  /** Share of the window used, 0..1. */
  utilization?: number;
  /** When the window resets, in Unix seconds. */
  resetsAt?: number;
  status?: string;
  /** When this reading arrived (ISO). */
  seenAt: string;
}

type PlanLimits = Partial<Record<WindowName, PlanWindow>>;
/** Readings per Claude account, by its number (1 = CLAUDE_CODE_OAUTH_TOKEN, 2 = CLAUDE_CODE_OAUTH_TOKEN_2, ...). */
type AllLimits = Record<string, PlanLimits>;

const WINDOWS: Record<WindowName, string> = { five_hour: '5-hour', seven_day: 'Weekly' };

let cache: AllLimits | null = null;

function filePath(): string {
  return path.join(config.DATA_DIR, 'plan-limits.json');
}

function load(): AllLimits {
  if (cache) return cache;
  try {
    const raw = JSON.parse(fs.readFileSync(filePath(), 'utf8')) as Record<string, unknown>;
    // Before there were several accounts the file held one account's windows at the top level.
    cache = 'five_hour' in raw || 'seven_day' in raw ? { 1: raw as PlanLimits } : (raw as AllLimits);
  } catch {
    cache = {};
  }
  return cache;
}

function save(all: AllLimits): void {
  cache = all;
  fs.mkdirSync(config.DATA_DIR, { recursive: true });
  atomicWriteFileSync(filePath(), JSON.stringify(all, null, 2));
  mirrorToGroups(all);
}

/**
 * A copy in every group's folder, so workspace scripts (which see the group folder read-only as
 * $RECORD) can chart the plan windows without Claude, e.g. the /usage PNG. Percentages and reset
 * times only: nothing secret. Never throws.
 */
function mirrorToGroups(all: AllLimits): void {
  try {
    const root = path.join(config.DATA_DIR, 'groups');
    if (!fs.existsSync(root)) return;
    const body = JSON.stringify(all, null, 2);
    for (const name of fs.readdirSync(root)) {
      if (!name.startsWith('group_')) continue;
      try {
        atomicWriteFileSync(path.join(root, name, 'plan-limits.json'), body);
      } catch {
        // One group's folder failing must not stop the others.
      }
    }
  } catch (error) {
    console.warn('[PlanLimits] Could not mirror the readings to the groups:', (error as Error).message);
  }
}

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

function readWindow(raw: unknown, seenAt: string): PlanWindow | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const w = raw as Record<string, unknown>;
  const reading = { utilization: num(w.utilization), resetsAt: num(w.resetsAt), status: str(w.status), seenAt };
  return reading.utilization === undefined && reading.resetsAt === undefined && reading.status === undefined ? undefined : reading;
}

/** Keep the windows from one rate_limit_event's rate_limit_info, for `account`. Never throws. */
export function recordRateLimit(info: unknown, now = new Date(), account = 1): void {
  try {
    if (!info || typeof info !== 'object') return;
    const i = info as Record<string, unknown>;
    const seenAt = now.toISOString();
    const update: PlanLimits = {};
    const unified = i.unifiedWindows as Record<string, unknown> | undefined;
    for (const name of Object.keys(WINDOWS) as WindowName[]) {
      const w = readWindow(unified?.[name], seenAt);
      if (w) update[name] = w;
    }
    // The documented single-window form.
    const type = str(i.rateLimitType);
    if (type && type in WINDOWS && !update[type as WindowName]) {
      const w = readWindow(i, seenAt);
      if (w) update[type as WindowName] = w;
    }
    if (!Object.keys(update).length) return;
    const all = load();
    save({ ...all, [account]: { ...all[account], ...update } });
    const week = update.seven_day;
    if (week?.utilization !== undefined && week.resetsAt !== undefined) addHistory(account, { t: now.getTime(), u: week.utilization, r: week.resetsAt });
  } catch (error) {
    console.warn('[PlanLimits] Could not record the rate limit reading:', (error as Error).message);
  }
}

/**
 * Notes that `account` hit a limit when no reading said when it ends (the error text alone):
 * it is treated as reached until `untilMs`, then tried again.
 */
export function recordLimitReached(account: number, untilMs: number, now = new Date()): void {
  try {
    const all = load();
    const current = all[account]?.five_hour;
    // A reading from the event itself is better: keep it when it already says "rejected".
    if (current?.status === 'rejected' && (current.resetsAt ?? 0) * 1000 > now.getTime()) return;
    save({
      ...all,
      [account]: { ...all[account], five_hour: { ...current, status: 'rejected', resetsAt: Math.ceil(untilMs / 1000), seenAt: now.toISOString() } },
    });
  } catch (error) {
    console.warn('[PlanLimits] Could not record a reached limit:', (error as Error).message);
  }
}

/** Until when (ms) `account` is at one of its limits, or undefined when it can be used. */
export function limitedUntil(account: number, now = Date.now()): number | undefined {
  let until: number | undefined;
  for (const w of Object.values(load()[account] ?? {})) {
    if (w?.status !== 'rejected' || w.resetsAt === undefined) continue;
    const resets = w.resetsAt * 1000;
    if (resets > now) until = Math.max(until ?? 0, resets);
  }
  return until;
}

/** How full `account` is, 0..1: the fuller of its open windows (0 when nothing is known yet). */
export function accountLoad(account: number, now = Date.now()): number {
  let load_ = 0;
  for (const w of Object.values(load()[account] ?? {})) {
    if (!w || w.utilization === undefined) continue;
    if (w.resetsAt !== undefined && w.resetsAt * 1000 <= now) continue; // that window has started over
    load_ = Math.max(load_, w.utilization);
  }
  return load_;
}

/** One window of `account` while it is open: how full (0..1) and when it resets (ms); 0 / undefined when unknown or past. */
export function openWindow(account: number, name: WindowName, now = Date.now()): { used: number; resetsAt?: number } {
  const w = load()[account]?.[name];
  if (!w || (w.resetsAt !== undefined && w.resetsAt * 1000 <= now)) return { used: 0 };
  return { used: w.utilization ?? 0, resetsAt: w.resetsAt !== undefined ? w.resetsAt * 1000 : undefined };
}

function when(unixSeconds: number, now: Date): string {
  const zone = config.SECRETARY_TIMEZONE;
  const at = new Date(unixSeconds * 1000);
  const day = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: zone });
  const time = at.toLocaleTimeString('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit' });
  if (day(at) === day(now)) return `today ${time}`;
  if (day(at) === day(new Date(now.getTime() + 86_400_000))) return `tomorrow ${time}`;
  return `${at.toLocaleDateString('en-GB', { timeZone: zone, weekday: 'short', day: 'numeric', month: 'short' })} ${time}`;
}

/** A local time for messages ("today 23:00"). */
export function localWhen(ms: number, now = new Date()): string {
  return when(Math.floor(ms / 1000), now);
}

function windowLines(limits: PlanLimits, now: Date): string[] {
  const lines: string[] = [];
  for (const name of Object.keys(WINDOWS) as WindowName[]) {
    const w = limits[name];
    if (!w) continue;
    const label = WINDOWS[name];
    if (w.resetsAt !== undefined && w.resetsAt * 1000 <= now.getTime()) {
      lines.push(`• ${label}: reset ${when(w.resetsAt, now)}; no newer reading yet`);
      continue;
    }
    const used = w.utilization !== undefined ? `${Math.round(w.utilization * 100)}% used` : 'usage unknown';
    const state = w.status === 'rejected' ? ' (limit reached)' : w.status === 'allowed_warning' ? ' (close to the limit)' : '';
    const resets = w.resetsAt !== undefined ? `, resets ${when(w.resetsAt, now)}` : '';
    lines.push(`• ${label}: ${used}${state}${resets}`);
  }
  return lines;
}

/**
 * Lines for /usage: how much of each subscription window is used and when it resets, for each of
 * the bot's `accounts` Claude accounts.
 */
export function describePlanLimits(now = new Date(), accounts = 1, plans: Record<number, string> = {}): string {
  const all = load();
  const seenTimes = Object.values(all).flatMap((limits) => Object.values(limits ?? {}).map((w) => Date.parse(w!.seenAt)));
  if (accounts <= 1) {
    const lines = windowLines(all[1] ?? {}, now);
    if (!lines.length) return 'Claude plan limits: no reading yet (one arrives with the next answer).';
    const seen = Math.max(...Object.values(all[1] ?? {}).map((w) => Date.parse(w!.seenAt)));
    return [`Claude plan limits (whole bot account, as of ${when(Math.floor(seen / 1000), now)}):`, ...lines].join('\n');
  }
  const parts: string[] = [];
  for (let account = 1; account <= accounts; account++) {
    const lines = windowLines(all[account] ?? {}, now);
    parts.push(`${accountHeading(account, plans)}:`, ...(lines.length ? lines : ['• no reading yet (one arrives with its next answer)']));
  }
  const asOf = seenTimes.length ? ` as of ${when(Math.floor(Math.max(...seenTimes) / 1000), now)}` : '';
  const unlabeled = Array.from({ length: accounts }, (_, i) => i + 1).filter((account) => !plans[account]);
  const hint = unlabeled.length ? [`(Plan not set for account ${unlabeled.join(', ')}: /secret CLAUDE_PLAN_<n> Pro or Max)`] : [];
  return [`Claude plan limits (${accounts} accounts; started weeks are used first, the one that would leave the most unused at its reset first${asOf}):`, ...parts, ...hint].join('\n');
}

/** "Account 3" or, with a plan label, "Account 3 (Pro)". */
export function accountHeading(account: number, plans: Record<number, string> = {}): string {
  return plans[account] ? `Account ${account} (${plans[account]})` : `Account ${account}`;
}

/** When the newest reading of `account` arrived (ms), if any. */
export function lastReadingAt(account: number): number | undefined {
  const times = Object.values(load()[account] ?? {})
    .map((w) => (w ? Date.parse(w.seenAt) : NaN))
    .filter((t) => Number.isFinite(t));
  return times.length ? Math.max(...times) : undefined;
}

/** Drops what is known about `account` (its token was replaced: it is a different account now). */
export function forgetAccountReadings(account: number): void {
  try {
    const past = loadHistory();
    if (account in past) {
      delete past[account];
      atomicWriteFileSync(historyPath(), JSON.stringify(past));
    }
    const all = { ...load() };
    if (!(account in all)) return;
    delete all[account];
    save(all);
  } catch (error) {
    console.warn('[PlanLimits] Could not forget an account:', (error as Error).message);
  }
}

/** For tests: forget the in-memory copy. */
export function resetPlanLimitsCache(): void {
  cache = null;
  history = null;
}

// ── Weekly reading history: how fast each account's week is being used ──────────

/** One weekly reading: when (ms), how full (0..1), and the week it belongs to (its reset, Unix s). */
export interface WeekSample {
  t: number;
  u: number;
  r: number;
}

const HISTORY_KEEP_MS = 8 * 86_400_000;
/** Readings closer together than this replace each other, so the file stays small. */
const HISTORY_STEP_MS = 10 * 60_000;

let history: Record<string, WeekSample[]> | null = null;

function historyPath(): string {
  return path.join(config.DATA_DIR, 'plan-limits-history.json');
}

function loadHistory(): Record<string, WeekSample[]> {
  if (history) return history;
  try {
    history = JSON.parse(fs.readFileSync(historyPath(), 'utf8')) as Record<string, WeekSample[]>;
  } catch {
    history = {};
  }
  return history;
}

function addHistory(account: number, sample: WeekSample): void {
  try {
    const all = loadHistory();
    const list = (all[account] ?? []).filter((s) => s.t > sample.t - HISTORY_KEEP_MS && s.t <= sample.t);
    const last = list[list.length - 1];
    // Two readings of the same week close together: keep the newer one, but never the very first
    // reading of a week (it marks where the rate is measured from).
    if (last && last.r === sample.r && sample.t - last.t < HISTORY_STEP_MS && list.length > 1 && list[list.length - 2].r === sample.r) list.pop();
    list.push(sample);
    all[account] = list;
    fs.mkdirSync(config.DATA_DIR, { recursive: true });
    atomicWriteFileSync(historyPath(), JSON.stringify(all));
  } catch (error) {
    console.warn('[PlanLimits] Could not keep the weekly reading history:', (error as Error).message);
  }
}

/** The weekly readings of `account` (oldest first), or of every account when none is given. */
export function weekHistory(account: number): WeekSample[];
export function weekHistory(): Record<number, WeekSample[]>;
export function weekHistory(account?: number): WeekSample[] | Record<number, WeekSample[]> {
  const all = loadHistory();
  if (account !== undefined) return [...(all[account] ?? [])];
  return Object.fromEntries(Object.entries(all).map(([k, v]) => [Number(k), [...v]]));
}
