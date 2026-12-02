/**
 * Bot-free ("quiet") topics: topics of a forum group where the bot itself posts nothing.
 * A question asked there is answered in the group's quiet answer topic instead (as a reply
 * across topics), and anything the secretary tries to post there through the telegram tool
 * is moved to that topic too. Deleting, reacting and the like are untouched, so hooks can
 * still clean up a quiet topic.
 *
 * Thread ids: 0 stands for General, which has no thread id in Telegram.
 */

export interface QuietSettings {
  quietTopics?: number[];
  quietAnswerTopic?: number;
}

/** Thread id as stored in settings (General = 0) for a message's thread (General = undefined). */
export function settingId(threadId: number | undefined): number {
  return threadId ?? 0;
}

export function isQuietTopic(group: QuietSettings, threadId: number | undefined): boolean {
  return (group.quietTopics ?? []).includes(settingId(threadId));
}

/**
 * Where output meant for `threadId` should go instead, or null when it may stay. The
 * returned value is a Telegram thread id (undefined = General).
 */
export function quietRedirect(group: QuietSettings, threadId: number | undefined): { threadId: number | undefined } | null {
  if (!isQuietTopic(group, threadId)) return null;
  const to = group.quietAnswerTopic;
  if (to === undefined || isQuietTopic(group, to === 0 ? undefined : to)) return null;
  return { threadId: to === 0 ? undefined : to };
}

/** Methods that put a new message in a topic. */
export function postsMessage(method: string): boolean {
  return /^(send|copyMessages?$|forwardMessages?$)/.test(method);
}

/**
 * For a prepared telegram-tool payload: if it would post in a quiet topic, point it at the
 * quiet answer topic instead. Returns the topic it was moved from (for the log), or null.
 */
export function redirectQuietPost(group: QuietSettings, method: string, payload: Record<string, unknown>): number | null {
  if (!postsMessage(method)) return null;
  const raw = payload.message_thread_id;
  const thread = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : undefined;
  const moved = quietRedirect(group, thread);
  if (!moved) return null;
  if (moved.threadId === undefined) delete payload.message_thread_id;
  else payload.message_thread_id = moved.threadId;
  return settingId(thread);
}
