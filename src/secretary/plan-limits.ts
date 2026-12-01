/**
 * The Claude subscription's usage windows (the 5-hour session limit and the weekly limit), as
 * the Claude Agent SDK reports them in `rate_limit_event` messages during runs. Nothing is
 * fetched: the latest reading is kept in DATA_DIR/plan-limits.json and shown by /usage.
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

const WINDOWS: Record<WindowName, string> = { five_hour: '5-hour', seven_day: 'Weekly' };

let cache: PlanLimits | null = null;

function filePath(): string {
  return path.join(config.DATA_DIR, 'plan-limits.json');
}

function load(): PlanLimits {
  if (cache) return cache;
  try {
    cache = JSON.parse(fs.readFileSync(filePath(), 'utf8')) as PlanLimits;
  } catch {
    cache = {};
  }
  return cache;
}

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

function readWindow(raw: unknown, seenAt: string): PlanWindow | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const w = raw as Record<string, unknown>;
  const reading = { utilization: num(w.utilization), resetsAt: num(w.resetsAt), status: str(w.status), seenAt };
  return reading.utilization === undefined && reading.resetsAt === undefined && reading.status === undefined ? undefined : reading;
}

/** Keep the windows from one rate_limit_event's rate_limit_info. Never throws. */
export function recordRateLimit(info: unknown, now = new Date()): void {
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
    cache = { ...load(), ...update };
    fs.mkdirSync(config.DATA_DIR, { recursive: true });
    atomicWriteFileSync(filePath(), JSON.stringify(cache, null, 2));
  } catch (error) {
    console.warn('[PlanLimits] Could not record the rate limit reading:', (error as Error).message);
  }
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

/** Lines for /usage: how much of each subscription window is used and when it resets. */
export function describePlanLimits(now = new Date()): string {
  const limits = load();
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
  if (!lines.length) return 'Claude plan limits: no reading yet (one arrives with the next answer).';
  const seen = Math.max(...Object.values(limits).map((w) => Date.parse(w!.seenAt)));
  return [`Claude plan limits (whole bot account, as of ${when(Math.floor(seen / 1000), now)}):`, ...lines].join('\n');
}

/** For tests: forget the in-memory copy. */
export function resetPlanLimitsCache(): void {
  cache = null;
}
