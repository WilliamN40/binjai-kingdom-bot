/**
 * The waiting line for background jobs. A group runs a few jobs at once; further ones wait
 * their turn in arrival order instead of being refused, and start as running ones finish.
 * How many is dynamic: `minRunning` always may run, and more, up to `maxRunning`, while
 * `mayStartMore` agrees (the server has room, see capacity.ts). The caller pumps the line now
 * and then, so a job waiting for room starts once there is some.
 * While `hold()` is true (a deploy is waiting for the bot to go quiet) nothing new starts; the
 * caller keeps waiting jobs on disk, so they survive the restart and start afterwards.
 */

export interface QueuedJob {
  id: string;
  chatId: number;
}

export interface JobQueueOptions<T extends QueuedJob> {
  /** Jobs of one group that may run at the same time, at most. */
  maxRunning: number;
  /** Jobs of one group that may always run at the same time (default: maxRunning). */
  minRunning?: number;
  /**
   * Asked before a job beyond `minRunning` starts: `running` jobs of this group and `total` in
   * all groups run now. Without it, jobs run up to `maxRunning`.
   */
  mayStartMore?: (chatId: number, running: number, total: number) => boolean;
  /** Jobs of one group that may wait; a further one is refused. */
  maxWaiting: number;
  /** Runs the job; the queue moves on when the promise settles, however it ends. */
  run: (job: T) => Promise<void>;
  /** When true, waiting jobs are not started for now (see pump). */
  hold?: () => boolean;
  /** Called when a waiting job is about to start (to mark it as running on disk). */
  onStart?: (job: T) => void;
  /**
   * When a job may start at the earliest (ms), e.g. a retry backing off after a plan limit.
   * Until then it waits without holding up the jobs behind it; the caller's pump starts it later.
   */
  readyAt?: (job: T) => number | undefined;
  /** The clock (ms), for tests. */
  now?: () => number;
}

export interface JobQueue<T extends QueuedJob> {
  /** Start the job now, or line it up. `ahead` is how many jobs are in front of it. */
  submit(job: T): { state: 'started' | 'queued'; ahead: number };
  /** Take waiting jobs out of the line (for /stop); returns the ones removed. */
  cancelWaiting(chatId: number, match: (job: T) => boolean): T[];
  /** Start waiting jobs wherever there is room; call again after a hold ends. */
  pump(chatId?: number): void;
  counts(chatId?: number): { running: number; waiting: number };
  waiting(chatId: number): T[];
  /** The jobs of a group that are running now, oldest first. */
  runningJobs(chatId: number): T[];
  /**
   * Moves a waiting job to another place in its group's line (1 = next to start; past the end =
   * last). Returns the line in its new order, or undefined when no such job is waiting.
   */
  move(chatId: number, jobId: string, position: number): T[] | undefined;
}

export function createJobQueue<T extends QueuedJob>(options: JobQueueOptions<T>): JobQueue<T> {
  const running = new Map<number, Set<string>>();
  const runningSpecs = new Map<string, T>();
  const lines = new Map<number, T[]>();
  const held = () => options.hold?.() ?? false;
  const now = options.now ?? Date.now;
  const ready = (job: T): boolean => {
    const at = options.readyAt?.(job);
    return at === undefined || at <= now();
  };
  const minRunning = Math.min(options.minRunning ?? options.maxRunning, options.maxRunning);
  const total = () => {
    let n = 0;
    for (const set of running.values()) n += set.size;
    return n;
  };
  /** Whether one more job of this group may start now (holds aside). */
  const room = (chatId: number): boolean => {
    const here = running.get(chatId)?.size ?? 0;
    if (here >= options.maxRunning) return false;
    if (here < minRunning) return true;
    if (!options.mayStartMore) return true;
    try {
      return options.mayStartMore(chatId, here, total());
    } catch {
      return false;
    }
  };

  function start(job: T): void {
    const active = running.get(job.chatId) ?? new Set<string>();
    running.set(job.chatId, active);
    active.add(job.id);
    runningSpecs.set(job.id, job);
    const done = () => {
      active.delete(job.id);
      runningSpecs.delete(job.id);
      if (!active.size) running.delete(job.chatId);
      pump(job.chatId);
    };
    let work: Promise<void>;
    try {
      work = options.run(job);
    } catch (error) {
      work = Promise.reject(error);
    }
    work.then(done, done);
  }

  function pump(chatId?: number): void {
    if (held()) return;
    for (const id of chatId === undefined ? [...lines.keys()] : [chatId]) {
      const line = lines.get(id);
      while (line?.length && room(id)) {
        // The first job in line that may start now; one backing off keeps its place.
        const at = line.findIndex(ready);
        if (at < 0) break;
        const [job] = line.splice(at, 1);
        options.onStart?.(job);
        start(job);
      }
      if (line && !line.length) lines.delete(id);
    }
  }

  return {
    submit(job) {
      const line = lines.get(job.chatId) ?? [];
      // Never jump the line: a job starts at once only when nobody who may start is waiting
      // (a job backing off does not count), and only when it may start itself.
      if (!line.some(ready) && ready(job) && !held() && room(job.chatId)) {
        start(job);
        return { state: 'started', ahead: 0 };
      }
      if (line.length >= options.maxWaiting) {
        const here = running.get(job.chatId)?.size ?? 0;
        throw new Error(`This group already has ${here} background jobs running and ${line.length} waiting. Wait for some to finish, or /stop.`);
      }
      line.push(job);
      lines.set(job.chatId, line);
      return { state: 'queued', ahead: line.length - 1 };
    },
    cancelWaiting(chatId, match) {
      const line = lines.get(chatId) ?? [];
      const removed = line.filter(match);
      if (removed.length) {
        const kept = line.filter((job) => !match(job));
        if (kept.length) lines.set(chatId, kept);
        else lines.delete(chatId);
      }
      return removed;
    },
    pump,
    counts(chatId) {
      const size = (m: Map<number, { size?: number; length?: number }>) => {
        let n = 0;
        for (const [id, v] of m) if (chatId === undefined || id === chatId) n += v.size ?? v.length ?? 0;
        return n;
      };
      return { running: size(running), waiting: size(lines) };
    },
    waiting(chatId) {
      return [...(lines.get(chatId) ?? [])];
    },
    runningJobs(chatId) {
      return [...(running.get(chatId) ?? [])].map((id) => runningSpecs.get(id)).filter((job): job is T => job !== undefined);
    },
    move(chatId, jobId, position) {
      const line = lines.get(chatId);
      const from = line?.findIndex((job) => job.id === jobId) ?? -1;
      if (!line || from < 0) return undefined;
      const [job] = line.splice(from, 1);
      const to = Math.min(Math.max(Math.trunc(position) - 1, 0), line.length);
      line.splice(to, 0, job);
      return [...line];
    },
  };
}
