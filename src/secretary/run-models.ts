/**
 * Which model recent answer runs ended on, so a short follow-up ("yes do that", "juga", "lanjut")
 * can stay on the model that did the work it follows (see model-router.ts, followUp).
 *
 * Kept in memory only and bounded: after a restart the router simply has no history for a while.
 * Holds model ids, message numbers and times, never message text.
 */

interface Seen {
  model: string;
  at: number;
}

const MAX_ENTRIES = 2000;
const byMessage = new Map<string, Seen>();
const byAsker = new Map<string, Seen>();

function put(map: Map<string, Seen>, key: string, value: Seen): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > MAX_ENTRIES) map.delete(map.keys().next().value as string);
}

const askerKey = (chatId: number, userId: number, thread: number | undefined) => `${chatId}:${userId}:${thread ?? 0}`;

/** Notes the model a finished run ended on, for its asker and for every message it posted. */
export function noteRunModel(
  chatId: number,
  run: { userId?: number; thread?: number; model?: string; messageIds?: number[] },
  at = Date.now(),
): void {
  if (!run.model) return;
  const seen = { model: run.model, at };
  if (run.userId) put(byAsker, askerKey(chatId, run.userId, run.thread), seen);
  for (const id of run.messageIds ?? []) put(byMessage, `${chatId}:${id}`, seen);
}

/** The model of the run that posted this bot message, if known. */
export function modelOfBotMessage(chatId: number, messageId: number): string | undefined {
  return byMessage.get(`${chatId}:${messageId}`)?.model;
}

/** The model this person's last run in this topic ended on, if it ended within `withinMs`. */
export function lastRunModel(chatId: number, userId: number | undefined, thread: number | undefined, withinMs = 15 * 60_000, now = Date.now()): string | undefined {
  if (!userId) return undefined;
  const seen = byAsker.get(askerKey(chatId, userId, thread));
  return seen && now - seen.at <= withinMs ? seen.model : undefined;
}

/** Tests only. */
export function clearRunModels(): void {
  byMessage.clear();
  byAsker.clear();
}
