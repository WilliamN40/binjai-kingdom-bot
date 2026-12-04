/**
 * How much the bot may run at once, from what the bot's own server has left.
 *
 * Every answer, scheduled task and background job is its own Claude process inside the bot's
 * container (roughly 200-300 MB each; docker-compose gives the container 4 GB and 2 CPUs), so
 * the container's free memory and CPU decide how many more fit. Three kinds of work, three pools:
 *
 * - Direct answers (mentions, replies, /ask): a guaranteed number at once
 *   (SECRETARY_MAX_CONCURRENT), and beyond that more while the container still has memory for
 *   another process, up to a hard ceiling (SECRETARY_MAX_CONCURRENT_HARD). Jobs and scheduled
 *   tasks never take these slots, so a question is never stuck behind them.
 * - Scheduled tasks: a small pool of their own (SECRETARY_MAX_TASKS).
 * - Background jobs (see job-queue.ts): at least SECRETARY_JOBS_MIN at once; more, up to
 *   SECRETARY_JOBS_MAX, only while the server has memory and CPU to spare and some Claude account
 *   still has room for another (jobGate).
 *
 * Hooks and scheduled scripts use no Claude and no slot. Readings come from the container's
 * cgroup (v2, else v1), falling back to the whole machine (/proc/meminfo, load average).
 */

import * as fs from 'fs';
import * as os from 'os';

export interface ServerLoad {
  /** Memory the container can still use, in MB (undefined when nothing could be read). */
  freeMb?: number;
  /** Average CPU use over the last few minutes, as a share of the CPUs the container may use, 0..100. */
  cpuPct?: number;
}

// ── Reading the container ────────────────────────────────────────────

const MB = 1024 * 1024;

function readText(file: string): string | undefined {
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    return undefined;
  }
}

function statField(text: string | undefined, key: string): number | undefined {
  const match = text ? new RegExp(`^${key}\\s+(\\d+)`, 'm').exec(text) : null;
  return match ? Number(match[1]) : undefined;
}

/** Available memory of the whole machine (MemAvailable), in bytes. */
function machineAvailable(): number {
  const kb = statField(readText('/proc/meminfo')?.replace(/:/g, ''), 'MemAvailable');
  return kb !== undefined ? kb * 1024 : os.freemem();
}

/**
 * Free memory for the container: its limit minus what it uses (page cache that can be dropped
 * counts as free), never more than the machine itself has left.
 */
export function readFreeMb(root = '/sys/fs/cgroup'): number | undefined {
  try {
    const machine = machineAvailable();
    // cgroup v2
    const max = readText(`${root}/memory.max`);
    const current = Number(readText(`${root}/memory.current`));
    if (max !== undefined && Number.isFinite(current)) {
      const stat = readText(`${root}/memory.stat`);
      const reclaimable = statField(stat, 'inactive_file') ?? 0;
      const used = Math.max(0, current - reclaimable);
      const free = max === 'max' ? machine : Math.min(machine, Number(max) - used);
      return Math.max(0, Math.round(free / MB));
    }
    // cgroup v1
    const limit = Number(readText(`${root}/memory/memory.limit_in_bytes`));
    const usage = Number(readText(`${root}/memory/memory.usage_in_bytes`));
    if (Number.isFinite(limit) && Number.isFinite(usage)) {
      const reclaimable = statField(readText(`${root}/memory/memory.stat`), 'total_inactive_file') ?? 0;
      const used = Math.max(0, usage - reclaimable);
      // An unlimited v1 group reports a huge number.
      const free = limit > machine * 4 ? machine : Math.min(machine, limit - used);
      return Math.max(0, Math.round(free / MB));
    }
    return Math.round(machine / MB);
  } catch {
    return undefined;
  }
}

/** CPUs the container may use (cpu.max / cfs quota), else the machine's count. */
function cpuAllowance(root: string): number {
  const v2 = readText(`${root}/cpu.max`);
  if (v2) {
    const [quota, period] = v2.split(/\s+/);
    if (quota !== 'max' && Number(period) > 0) return Number(quota) / Number(period);
  }
  const quota = Number(readText(`${root}/cpu/cpu.cfs_quota_us`));
  const period = Number(readText(`${root}/cpu/cpu.cfs_period_us`));
  if (quota > 0 && period > 0) return quota / period;
  return Math.max(1, os.cpus().length);
}

/** CPU time the container has used so far, in microseconds (undefined when not readable). */
function cpuUsedUs(root: string): number | undefined {
  const v2 = statField(readText(`${root}/cpu.stat`), 'usage_usec');
  if (v2 !== undefined) return v2;
  const v1 = Number(readText(`${root}/cpuacct/cpuacct.usage`));
  return Number.isFinite(v1) && v1 > 0 ? v1 / 1000 : undefined;
}

/** How far back the CPU average looks. */
const CPU_WINDOW_MS = 5 * 60_000;

/** Samples CPU use each time it is asked (the job pump asks every 10 s) and averages the last 5 minutes. */
export class CpuMeter {
  private samples: Array<{ at: number; usedUs: number }> = [];

  constructor(private readonly root = '/sys/fs/cgroup') {}

  read(now = Date.now()): number | undefined {
    const used = cpuUsedUs(this.root);
    if (used === undefined) {
      // No cgroup reading: the machine's 5-minute load average, per CPU.
      const load = os.loadavg()[1];
      return Number.isFinite(load) ? Math.min(100, (load / Math.max(1, os.cpus().length)) * 100) : undefined;
    }
    this.samples.push({ at: now, usedUs: used });
    while (this.samples.length > 2 && now - this.samples[1].at >= CPU_WINDOW_MS) this.samples.shift();
    const first = this.samples[0];
    const span = now - first.at;
    // Not enough history yet (just started): no reading rather than a noisy one.
    if (span < 20_000) return undefined;
    const pct = ((used - first.usedUs) / 1000 / span / cpuAllowance(this.root)) * 100;
    return Math.max(0, Math.min(100, pct));
  }
}

const cpuMeter = new CpuMeter();
let cached: { at: number; load: ServerLoad } | undefined;

/** The container's load now (cached for a second: several gates may ask at once). */
export function serverLoad(now = Date.now()): ServerLoad {
  if (cached && now - cached.at < 1000) return cached.load;
  const load: ServerLoad = { freeMb: readFreeMb(), cpuPct: cpuMeter.read(now) };
  cached = { at: now, load };
  return load;
}

// ── Gates ────────────────────────────────────────────────────────────

export interface JobLimits {
  /** Jobs that always may run at once (still subject to hold: deploy, all accounts at limit). */
  min: number;
  /** Jobs that never run at once beyond this. */
  max: number;
  /** A job beyond `min` starts only while the container has at least this much memory free (MB). */
  minFreeMb: number;
  /** ...and its CPU average is below this (percent). */
  maxCpuPct: number;
  /** From this many running jobs on, a further one also needs the Claude account in use under `claudeMaxUsed`. */
  claudeGateFrom: number;
  /** Share (0..1) of the active account's 5-hour window. */
  claudeMaxUsed: number;
}

export interface GateResult {
  ok: boolean;
  /** Why not, for logs and /jobs-style listings. */
  why?: string;
}

/**
 * May one more background job start, with `running` jobs already running (in all groups)?
 * `claudeUsed` is the 5-hour use (0..1), with what running runs hold, of the account a new job
 * would start on now: the one with the most room across ALL accounts (accounts.ts jobAccountUse).
 * Undefined when no account has room.
 */
export function jobGate(running: number, limits: JobLimits, load: ServerLoad, claudeUsed: number | undefined): GateResult {
  if (running < limits.min) return { ok: true };
  if (running >= limits.max) return { ok: false, why: `${running} jobs running (the most is ${limits.max})` };
  if (load.freeMb === undefined) return { ok: false, why: 'the server memory could not be read' };
  if (load.freeMb < limits.minFreeMb) return { ok: false, why: `only ${load.freeMb} MB free on the server (needs ${limits.minFreeMb})` };
  if (load.cpuPct !== undefined && load.cpuPct > limits.maxCpuPct) {
    return { ok: false, why: `server CPU at ${Math.round(load.cpuPct)}% (limit ${limits.maxCpuPct}%)` };
  }
  if (running >= limits.claudeGateFrom) {
    if (claudeUsed === undefined) return { ok: false, why: 'no Claude account has room' };
    if (claudeUsed >= limits.claudeMaxUsed) {
      return { ok: false, why: `even the Claude account with the most room is ${Math.round(claudeUsed * 100)}% into its 5-hour limit, counting running runs (more jobs only under ${Math.round(limits.claudeMaxUsed * 100)}%)` };
    }
  }
  return { ok: true };
}

/**
 * Runs at most `soft` tasks at once for sure, and more, up to `hard`, while `extra()` says the
 * server has room for another. A task over the soft limit that has to wait is admitted as soon as
 * a slot frees or `extra()` turns true (checked every `recheckMs`).
 */
export class SoftSemaphore {
  private active = 0;
  private waiting: Array<() => void> = [];
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly soft: number,
    private readonly hard: number = soft,
    private readonly extra: () => boolean = () => false,
    private readonly recheckMs = 5000,
  ) {}

  get running(): number {
    return this.active;
  }

  get queued(): number {
    return this.waiting.length;
  }

  private mayStart(): boolean {
    if (this.active < this.soft) return true;
    if (this.active >= this.hard) return false;
    try {
      return this.extra();
    } catch {
      return false;
    }
  }

  private wake(): void {
    while (this.waiting.length && this.mayStart()) {
      // Count it now, so the next check in this loop sees it.
      this.active++;
      this.waiting.shift()!();
    }
    if (!this.waiting.length && this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    } else if (this.waiting.length && !this.timer && this.hard > this.soft) {
      this.timer = setInterval(() => this.wake(), this.recheckMs);
      this.timer.unref?.();
    }
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    // Nobody jumps the line: a newcomer waits while others wait.
    if (!this.waiting.length && this.mayStart()) {
      this.active++;
    } else {
      await new Promise<void>((resolve) => {
        this.waiting.push(resolve);
        this.wake();
      });
    }
    try {
      return await task();
    } finally {
      this.active--;
      this.wake();
    }
  }
}
