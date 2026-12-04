/**
 * What happens to a background job that hits a Claude plan limit (see runJob in group.ts).
 *
 * Seen 4 Dec 2026 (PALE ATLAS dev07, job 94ec): the job and its three retries all hit the limit
 * within 90 seconds, because each retry went back in line at once and the account picker offered
 * the same accounts again; then one unrecorded line said it "did not finish", and nobody saw it.
 * Now a retry waits first (LIMIT_RETRY_DELAYS_MS), accounts refused for a model are parked for
 * that model (accounts.ts), and the final notice is recorded and tags the person it ran for.
 */

/** How long each retry waits before it may start: 2, then 10, then 30 minutes. */
export const LIMIT_RETRY_DELAYS_MS = [2 * 60_000, 10 * 60_000, 30 * 60_000] as const;

/** How often a job is put back in line for running out of Claude usage before it gives up. */
export const MAX_LIMIT_RETRIES = LIMIT_RETRY_DELAYS_MS.length;

/** The wait before retry number `retry` (1 = the first retry). */
export function limitRetryDelay(retry: number): number {
  const i = Math.min(Math.max(retry, 1), LIMIT_RETRY_DELAYS_MS.length) - 1;
  return LIMIT_RETRY_DELAYS_MS[i];
}

/** "2 min", "1 h 30 min". */
export function shortDuration(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}

/**
 * The @username to tag for a job's asker label ("William N (@WilliamN40)"), or undefined when the
 * label has none (then nobody is tagged; the notice still replies to the request).
 */
export function mentionOf(asker: string | undefined): string | undefined {
  const m = /@([A-Za-z0-9_]{4,32})\b/.exec(asker ?? '');
  return m ? `@${m[1]}` : undefined;
}

/** Fields of a job the notices need. */
export interface NoticeJob {
  title: string;
  asker: string;
  limitRetries?: number;
}

/** The notice when a job gives up after its last limit retry. */
export function limitGiveUpNotice(job: NoticeJob, reason: string): string {
  const tag = mentionOf(job.asker);
  const tries = (job.limitRetries ?? 0) + 1;
  const waits = LIMIT_RETRY_DELAYS_MS.slice(0, job.limitRetries ?? 0).map(shortDuration);
  return (
    `⚠️ ${tag ? `${tag} ` : ''}The background job "${job.title}" did not finish: it hit the Claude usage limit ${tries} time(s)` +
    `${waits.length ? ` (retried after ${waits.join(', ')})` : ''} and was dropped. ` +
    `Last error: ${reason.slice(0, 300)}\nAsk me to start it again when there is usage.`
  );
}

/** The notice when a job fails for another reason (not stopped by a person, not timed out). */
export function failureNotice(job: NoticeJob, reason: string): string {
  const tag = mentionOf(job.asker);
  return `⚠️ ${tag ? `${tag} ` : ''}The background job "${job.title}" did not finish: ${reason.slice(0, 300)}`;
}

/** The notice when a job that had done work goes back in line after a limit, and when it carries on. */
export function limitPauseNotice(title: string, delayMs: number): string {
  return `⏸ ${title}: the bot's Claude usage ran out partway. It carries on by itself in about ${shortDuration(delayMs)} (on another account if one has room), from where it stopped.`;
}
