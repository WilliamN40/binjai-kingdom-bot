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
function mirrorToGroups(all: unknown, file = 'plan-limits.json'): void {
  try {
    const root = path.join(config.DATA_DIR, 'groups');
    if (!fs.existsSync(root)) return;
    const body = JSON.stringify(all, null, 2);
    for (const name of fs.readdirSync(root)) {
      if (!name.startsWith('group_')) continue;
      try {
        atomicWriteFileSync(path.join(root, name, file), body);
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
    recordModelWeeksFromInfo(i, seenAt, account);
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
    const lines = [...windowLines(all[1] ?? {}, now), ...modelWeekLines(1, now)];
    if (!lines.length) return 'Claude plan limits: no reading yet (one arrives with the next answer).';
    const seen = Math.max(...Object.values(all[1] ?? {}).map((w) => Date.parse(w!.seenAt)));
    return [`Claude plan limits (whole bot account, as of ${when(Math.floor(seen / 1000), now)}):`, ...lines].join('\n');
  }
  const parts: string[] = [];
  for (let account = 1; account <= accounts; account++) {
    const lines = [...windowLines(all[account] ?? {}, now), ...modelWeekLines(account, now)];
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
    const weeks = { ...loadModelWeeks() };
    if (account in weeks) {
      delete weeks[account];
      saveModelWeeks(weeks);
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
  modelCache = null;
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

// ── Per-model weekly limits ("Current week (Fable)") ─────────────────────────────

/**
 * Besides the 5-hour and the all-models weekly window, Claude has weekly windows of their own for
 * some models (William, 4 Dec 2026, msgs 36908-36914: the Fable week ran out while the readings
 * above showed room). Two sources report them, both checked against the CLI shipped in
 * node_modules (Claude Code's own /usage titles them "Current week (<display_name>)"):
 * - the usage endpoint (usage-refresh.ts): `limits[]` rows of kind 'weekly_scoped' with
 *   scope.model.display_name, percent (0..100) and resets_at (ISO); older bodies also carry
 *   top-level seven_day_opus / seven_day_sonnet ({utilization 0..100, resets_at});
 * - the rate_limit_event of a run: unifiedWindows.seven_day_overage_included (the per-model
 *   bucket, 0..1, the CLI calls it the "Fable limit"), and a one-window event whose rateLimitType
 *   is seven_day_overage_included / seven_day_opus / seven_day_sonnet.
 * Kept per account and model family (fable, opus, sonnet: the first word of the name, lower case)
 * in DATA_DIR/model-limits.json, mirrored to the group folders like plan-limits.json. A model week
 * never makes the whole account "limited" (other models still run there); the account picker
 * (accounts.ts) skips an account for that model only.
 */
export interface ModelWeek extends PlanWindow {
  /** The server's label, e.g. "Fable". */
  name: string;
  source: 'endpoint' | 'event';
}

type ModelWeeks = Record<string, Record<string, ModelWeek>>;

/** The CLI's own labels for the per-model limit types of a rate_limit_event. */
export const MODEL_LIMIT_TYPES: Record<string, string> = {
  seven_day_overage_included: 'Fable',
  seven_day_opus: 'Opus',
  seven_day_sonnet: 'Sonnet',
};

/**
 * ESTIMATE ONLY, used when an account has no reading of a model's own week yet: that week's size
 * as a share of the all-models weekly allowance. Owner's rule of thumb (William, 4 Dec 2026,
 * msg 36909): "fable limit weekly is half of weekly usage". So with no reading, Fable's week is
 * taken as used ≈ min(100%, 2 × the weekly %) (as if all weekly use had been Fable: an upper
 * bound) and its size as ½ of the week. Every place that shows or uses it says "est.".
 */
export const MODEL_WEEK_SHARE_ESTIMATE: Record<string, number> = { fable: 0.5 };

let modelCache: ModelWeeks | null = null;

function modelPath(): string {
  return path.join(config.DATA_DIR, 'model-limits.json');
}

function loadModelWeeks(): ModelWeeks {
  if (modelCache) return modelCache;
  try {
    modelCache = JSON.parse(fs.readFileSync(modelPath(), 'utf8')) as ModelWeeks;
  } catch {
    modelCache = {};
  }
  return modelCache;
}

function saveModelWeeks(all: ModelWeeks): void {
  modelCache = all;
  fs.mkdirSync(config.DATA_DIR, { recursive: true });
  atomicWriteFileSync(modelPath(), JSON.stringify(all, null, 2));
  mirrorToGroups(all, 'model-limits.json');
}

/** The model family of a model id or label: "claude-fable-5-5" / "Fable" / "Opus 5" → fable / fable / opus. */
export function familyOf(name: string | undefined): string | undefined {
  if (!name) return undefined;
  const m = /^([a-z]+)/i.exec(name.trim().replace(/^claude-/i, ''));
  return m ? m[1].toLowerCase() : undefined;
}

/** One model week as recordRateLimit takes it (the usage endpoint's rows are turned into this). */
export interface ModelWeekInfo {
  name: string;
  /** 0..1. */
  utilization?: number;
  /** Unix seconds. */
  resetsAt?: number;
  status?: string;
}

function recordModelWeeksFromInfo(i: Record<string, unknown>, seenAt: string, account: number): void {
  const found = new Map<string, ModelWeek>();
  const put = (name: string, w: PlanWindow | undefined, source: ModelWeek['source']) => {
    const family = familyOf(name);
    if (!family || !w) return;
    const before = found.get(family);
    // A rejecting one-window event beats the unified reading of the same event.
    found.set(family, { ...before, ...w, ...(before?.status === 'rejected' && w.status !== 'rejected' ? { status: 'rejected' } : {}), name, source });
  };
  // From the usage endpoint (usage-refresh.ts usageBodyToInfo).
  const listed = Array.isArray(i.modelWeeks) ? (i.modelWeeks as unknown[]) : [];
  for (const row of listed) {
    if (!row || typeof row !== 'object') continue;
    const r = row as Record<string, unknown>;
    if (typeof r.name === 'string') put(r.name, readWindow(r, seenAt), 'endpoint');
  }
  // From a run's rate_limit_event: the unified per-model bucket.
  const unified = i.unifiedWindows as Record<string, unknown> | undefined;
  put(MODEL_LIMIT_TYPES.seven_day_overage_included, readWindow(unified?.seven_day_overage_included, seenAt), 'event');
  // The documented one-window form, when it is about a model's own week.
  const type = str(i.rateLimitType);
  if (type && type in MODEL_LIMIT_TYPES) put(MODEL_LIMIT_TYPES[type], readWindow(i, seenAt), 'event');
  if (!found.size) return;
  const all = loadModelWeeks();
  const here = { ...(all[account] ?? {}) };
  for (const [family, w] of found) here[family] = { ...here[family], ...w };
  saveModelWeeks({ ...all, [account]: here });
}

/** The stored model weeks of `account` (also past ones), by family. */
export function modelWeeks(account: number): Record<string, ModelWeek> {
  return { ...(loadModelWeeks()[account] ?? {}) };
}

/** Families that have a week of their own: any seen in a reading, plus those with an estimate rule. */
export function scopedFamilies(): string[] {
  const seen = new Set(Object.keys(MODEL_WEEK_SHARE_ESTIMATE));
  for (const weeks of Object.values(loadModelWeeks())) for (const family of Object.keys(weeks ?? {})) seen.add(family);
  return [...seen].sort();
}

/** What is known of `account`'s week for `family` now. */
export interface ModelWeekView {
  family: string;
  name: string;
  /** 0..1. */
  used: number;
  /** ms. */
  resetsAt?: number;
  /** Claude said this week is at its limit. */
  rejected: boolean;
  /** No reading: from MODEL_WEEK_SHARE_ESTIMATE and the all-models week (see there). */
  estimated: boolean;
}

/**
 * `account`'s week for a model (id or family) while it is open: the reading when there is one,
 * else the estimate (only for a family in MODEL_WEEK_SHARE_ESTIMATE, and only while the account's
 * all-models week is running). Undefined for a model without a week of its own.
 */
export function modelWeekView(account: number, model: string | undefined, now = Date.now()): ModelWeekView | undefined {
  const family = familyOf(model);
  if (!family) return undefined;
  const w = loadModelWeeks()[account]?.[family];
  // A reading without a reset time is only believed for a day (nothing else would ever end it).
  const open = w && (w.resetsAt !== undefined ? w.resetsAt * 1000 > now : now - Date.parse(w.seenAt) < 86_400_000);
  if (w && open) {
    return {
      family,
      name: w.name,
      used: w.utilization ?? 0,
      resetsAt: w.resetsAt !== undefined ? w.resetsAt * 1000 : undefined,
      rejected: w.status === 'rejected' || (w.utilization ?? 0) >= 1,
      estimated: false,
    };
  }
  const share = MODEL_WEEK_SHARE_ESTIMATE[family];
  if (!share) return undefined;
  const week = openWindow(account, 'seven_day', now);
  if (week.resetsAt === undefined) return undefined;
  return { family, name: w?.name ?? family[0].toUpperCase() + family.slice(1), used: Math.min(1, week.used / share), resetsAt: week.resetsAt, rejected: false, estimated: true };
}

/** /usage lines for `account`'s model weeks ("• Fable week: 62% used, resets Tue 8 Dec 14:00"). */
export function modelWeekLines(account: number, now = new Date()): string[] {
  const lines: string[] = [];
  const hasWeek = openWindow(account, 'seven_day', now.getTime()).resetsAt !== undefined;
  for (const family of scopedFamilies()) {
    const stored = loadModelWeeks()[account]?.[family];
    const view = modelWeekView(account, family, now.getTime());
    if (!view) {
      if (stored?.resetsAt !== undefined) lines.push(`• ${stored.name} week: reset ${when(stored.resetsAt, now)}; no newer reading yet`);
      continue;
    }
    if (view.estimated) {
      if (hasWeek) lines.push(`• ${view.name} week: ~${Math.round(view.used * 100)}% est. (no ${view.name} reading yet; taken as ${Math.round((MODEL_WEEK_SHARE_ESTIMATE[family] ?? 1) * 100)}% of the weekly allowance)`);
      continue;
    }
    const state = view.rejected ? ' (limit reached)' : stored?.status === 'allowed_warning' ? ' (close to the limit)' : '';
    const resets = view.resetsAt !== undefined ? `, resets ${when(Math.floor(view.resetsAt / 1000), now)}` : '';
    lines.push(`• ${view.name} week: ${Math.round(view.used * 100)}% used${state}${resets}`);
  }
  return lines;
}
