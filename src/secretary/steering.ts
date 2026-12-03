/**
 * Steering: messages that reach a run while it is working.
 *
 * A run reads its input from a RunInbox instead of a single prompt. The first message is the
 * question; anything pushed later reaches the model at its next step (the Agent SDK delivers a
 * user message that arrives during a turn after the current tool call, and one that arrives as
 * the turn ends starts another turn of the same run). Measured on SDK 0.3.332, 2026-12-01.
 *
 * The SteerRegistry knows which Telegram messages lead to which run: the question, the run's own
 * progress posts, and for background jobs the request and the message announcing the job. Edits
 * of and replies to those messages are passed to the run instead of starting a new one.
 */

import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { ImageAttachment } from '../providers/types.js';

/** A user message for the SDK: the text, with any pictures before it. */
export function userMessage(text: string, images: ImageAttachment[] = []): SDKUserMessage {
  return {
    type: 'user',
    message: {
      role: 'user',
      content: images.length
        ? [
            ...images.map((img) => ({
              type: 'image' as const,
              source: { type: 'base64' as const, media_type: img.mediaType, data: img.data },
            })),
            { type: 'text' as const, text },
          ]
        : text,
    },
    parent_tool_use_id: null,
    session_id: '',
    // Delivered at the run's next step, not held until the turn ends.
    priority: 'next',
  } as SDKUserMessage;
}

/**
 * The input of one run. Messages pushed before the run starts (while it waits for a free slot)
 * are kept and follow the question. Once closed it takes nothing more: push() says so, and the
 * caller handles the message another way.
 */
export class RunInbox {
  private queue: SDKUserMessage[] = [];
  /** Everything pushed, so a retry (see reopen) gets it all again. */
  private readonly pushed: SDKUserMessage[] = [];
  private wake: (() => void) | undefined;
  private started = false;
  private iterating = false;
  /** Bumped by reopen: a reader from before stops instead of taking the new attempt's messages. */
  private epoch = 0;
  private closedAtMs: number | undefined;

  get isOpen(): boolean {
    return this.closedAtMs === undefined;
  }

  /** When it was closed (ms since epoch), or undefined while open. */
  get closedAt(): number | undefined {
    return this.closedAtMs;
  }

  /** Puts the question in front of anything pushed so far and lets the SDK read. */
  start(first: SDKUserMessage): void {
    if (this.started) throw new Error('This run has already started.');
    this.started = true;
    this.queue.unshift(first);
    this.notify();
  }

  /**
   * Starts over for a new attempt of the same run (on another Claude account): the question
   * again, then everything pushed so far, open for more. Whoever read the old attempt stops.
   */
  reopen(first: SDKUserMessage): void {
    this.epoch++;
    this.queue = [first, ...this.pushed];
    this.started = true;
    this.iterating = false;
    this.closedAtMs = undefined;
    this.notify();
  }

  /** Hands a message to the run. False when the run no longer takes messages. */
  push(text: string, images: ImageAttachment[] = []): boolean {
    if (!this.isOpen) return false;
    const message = userMessage(text, images);
    this.queue.push(message);
    this.pushed.push(message);
    this.notify();
    return true;
  }

  close(): void {
    if (!this.isOpen) return;
    this.closedAtMs = Date.now();
    this.notify();
  }

  private notify(): void {
    const wake = this.wake;
    this.wake = undefined;
    wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage> {
    if (this.iterating) throw new Error('A run inbox can only be read once.');
    this.iterating = true;
    const epoch = this.epoch;
    for (;;) {
      if (epoch !== this.epoch) return;
      if (this.started && this.queue.length) {
        yield this.queue.shift()!;
        continue;
      }
      // Closing ends the input only once everything handed over has been read, so a message
      // pushed just before still reaches the run (it then answers it in a further turn).
      if (!this.isOpen) return;
      await new Promise<void>((resolve) => (this.wake = resolve));
    }
  }
}

/** A run (or a background job, waiting or running) that messages can be passed to. */
export interface SteerTarget {
  kind: 'answer' | 'job';
  /** The person the run works for; unset for runs a hook started (only managers may steer those). */
  askerId?: number;
  /** The message the run is answering, if it is one person's question or request. */
  questionId?: number;
  /**
   * Passes a message on; `compose` writes it for a run that is working (false) or a job that is
   * still waiting to start (true). False when the run no longer takes messages.
   */
  deliver(compose: (waiting: boolean) => string, images: ImageAttachment[]): boolean;
  /** Messages passed on to it, marked ✍ until it ends. */
  steered: number[];
  /**
   * Set once a message from someone other than the person the run works for was passed to it.
   * What only that person may trigger by their own words (their aircon) then needs their tap.
   */
  joinedByOthers?: boolean;
  isOpen(): boolean;
  /** When the run stopped taking messages, or undefined while it still does. */
  closedAt(): number | undefined;
}

/**
 * A message sent this soon after its run finished was written while it was still working (or as
 * its answer arrived), so it is answered as a question of its own instead of being dropped.
 * Kept short: later, a reply to one's own question is usually meant for the others.
 */
export const ENDED_GRACE_MS = 20_000;
const FORGET_AFTER_MS = 10 * 60_000;

export type SteerLookup =
  /** Nothing running is linked to that message, or the person may not steer it: handle as usual. */
  | { kind: 'none' }
  /** Runs that take the message. */
  | { kind: 'open'; targets: SteerTarget[] }
  /** It was sent as the run finished (see ENDED_GRACE_MS): answer it as a new question. */
  | { kind: 'ended' };

export class SteerRegistry {
  private readonly byMessage = new Map<string, Set<SteerTarget>>();

  private static key(chatId: number, messageId: number): string {
    return `${chatId}:${messageId}`;
  }

  link(chatId: number, messageId: number, target: SteerTarget): void {
    if (!Number.isInteger(messageId)) return;
    this.sweep();
    const key = SteerRegistry.key(chatId, messageId);
    const targets = this.byMessage.get(key) ?? new Set<SteerTarget>();
    targets.add(target);
    this.byMessage.set(key, targets);
  }

  /**
   * Which runs a message about `messageId` should go to. Anyone in the group may steer any run
   * (the owner's choice for a group of friends, 1 Dec 2026); what reaches the run says when it is
   * not from the person who asked (see steerText). `sentAt` is when the message was written.
   */
  lookup(chatId: number, messageId: number, sentAt = Date.now()): SteerLookup {
    const allowed = [...(this.byMessage.get(SteerRegistry.key(chatId, messageId)) ?? [])];
    if (!allowed.length) return { kind: 'none' };
    const open = allowed.filter((target) => target.isOpen());
    if (open.length) return { kind: 'open', targets: open };
    const recent = allowed.some((target) => sentAt - (target.closedAt() ?? 0) <= ENDED_GRACE_MS);
    return recent ? { kind: 'ended' } : { kind: 'none' };
  }

  /** Stops a message leading to a run (it was handed back to be answered on its own). */
  unlink(chatId: number, messageId: number, target: SteerTarget): void {
    const key = SteerRegistry.key(chatId, messageId);
    const targets = this.byMessage.get(key);
    if (!targets) return;
    targets.delete(target);
    if (!targets.size) this.byMessage.delete(key);
  }

  /** Drops runs that finished long ago. */
  sweep(now = Date.now()): void {
    for (const [key, targets] of this.byMessage) {
      for (const target of targets) {
        const closedAt = target.closedAt();
        if (closedAt !== undefined && now - closedAt > FORGET_AFTER_MS) targets.delete(target);
      }
      if (!targets.size) this.byMessage.delete(key);
    }
  }

  /** For tests and diagnostics. */
  size(): number {
    return this.byMessage.size;
  }
}

/** How a message passed to a run is introduced, so the model knows who said it and why it arrived late. */
export function steerText(options: {
  who: string;
  messageId: number;
  text: string;
  edited: boolean;
  /** The edited message is the question or request the run is working on. */
  isQuestion: boolean;
  /** It is a background job's run (or a job still waiting to start). */
  job: boolean;
  /** The job has not started yet: this becomes part of its instructions. */
  waiting?: boolean;
  /** Sent by the person the run works for (false for anyone else, and for runs a hook started). */
  fromAsker: boolean;
}): string {
  const { who, messageId, text, edited, isQuestion, job, waiting, fromAsker } = options;
  const what = job ? 'request' : 'question';
  const when = waiting ? 'before this job started' : 'while you were working';
  const head = edited
    ? isQuestion
      ? `${who} edited their ${what} (msg ${messageId}) ${when}. It now reads:`
      : `${who} edited their message (msg ${messageId}) ${when}. It now reads:`
    : `${who} added this ${when} (msg ${messageId}):`;
  return `${head}\n${text}\n\n${steerTail(messageId, waiting)}${rightsNote(who, fromAsker)}`;
}

/** What a run is told when another run passes it a message that belongs to its task (steer_running_work). */
export function passOnText(options: {
  who: string;
  messageId: number;
  text: string;
  /** The passing run's reason, in its own words. */
  why: string;
  waiting?: boolean;
  fromAsker: boolean;
}): string {
  const { who, messageId, text, why, waiting, fromAsker } = options;
  const when = waiting ? 'before this job started' : 'while you were working';
  const reason = why.replace(/\s+/g, ' ').trim().slice(0, 300);
  const head = `${who} asked this (msg ${messageId}) ${when}. Another of your runs picked it up and passed it to you as part of your task (its reason: ${reason}):`;
  return `${head}\n${text}\n\n${steerTail(messageId, waiting)}${rightsNote(who, fromAsker)}`;
}

function steerTail(messageId: number, waiting: boolean | undefined): string {
  return waiting
    ? `(Follow the newest version of what was asked. If msg ${messageId} turns out not to be about this job, hand it back with answer_separately so it gets its own answer.)`
    : '(Take this into account from here on. If it changes what was asked, follow the newest version; if something you already did no longer fits, say so in your answer. ' +
        `If msg ${messageId} is not about your task at all, hand it back with answer_separately instead of working on it.)`;
}

// The run keeps the asker's rights, so someone else's word is not the asker's go-ahead.
function rightsNote(who: string, fromAsker: boolean): string {
  return fromAsker
    ? ''
    : `\n(${who.split(' (')[0]} is not the person who asked. Help with it, but this run has the asker's rights: for anything only the asker may do, or that they did not ask for, check with them first.)`;
}
