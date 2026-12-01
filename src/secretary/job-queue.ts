/**
 * The waiting line for background jobs. A group runs a few jobs at once; further ones wait
 * their turn in arrival order instead of being refused, and start as running ones finish.
 * While `hold()` is true (a deploy is waiting for the bot to go quiet) nothing new starts; the
 * caller keeps waiting jobs on disk, so they survive the restart and start afterwards.
 */

export interface QueuedJob {
  id: string;
  chatId: number;
}

export interface JobQueueOptions<T extends QueuedJob> {
  /** Jobs of one group that may run at the same time. */
  maxRunning: number;
  /** Jobs of one group that may wait; a further one is refused. */
  maxWaiting: number;
  /** Runs the job; the queue moves on when the promise settles, however it ends. */
  run: (job: T) => Promise<void>;
  /** When true, waiting jobs are not started for now (see pump). */
  hold?: () => boolean;
  /** Called when a waiting job is about to start (to mark it as running on disk). */
  onStart?: (job: T) => void;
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
      while (line?.length && (running.get(id)?.size ?? 0) < options.maxRunning) {
        const job = line.shift()!;
        options.onStart?.(job);
        start(job);
      }
      if (line && !line.length) lines.delete(id);
    }
  }

  return {
    submit(job) {
      const line = lines.get(job.chatId) ?? [];
      const free = (running.get(job.chatId)?.size ?? 0) < options.maxRunning;
      // Never jump the line: a job starts at once only when nobody is waiting.
      if (free && !line.length && !held()) {
        start(job);
        return { state: 'started', ahead: 0 };
      }
      if (line.length >= options.maxWaiting) {
        throw new Error(`This group already has ${options.maxRunning} background jobs running and ${line.length} waiting. Wait for some to finish, or /stop.`);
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
