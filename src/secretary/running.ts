/**
 * What the secretary is busy with right now in each group: every answer, background job and
 * scheduled task while it runs, and the actions it has taken so far. Each run is shown the
 * others (in its prompt, and on request through the group_activity tool), so two people asking
 * for the same thing at the same moment do not get it done twice. Nothing here blocks anything:
 * it is information for the runs to act on.
 */

import type { SteerTarget } from './steering.js';

export type WorkKind = 'answer' | 'background job' | 'scheduled task';

export interface RunningWork {
  id: string;
  kind: WorkKind;
  /** A background job still waiting in line to start. */
  waiting?: boolean;
  /** How to pass it a message (answers and jobs; not scheduled tasks). */
  steer?: SteerTarget;
  /** Who asked, as the transcript shows them. */
  asker: string;
  /** The request, shortened. */
  request: string;
  startedAt: number;
  actions: Array<{ at: number; text: string }>;
}

const MAX_ACTIONS = 12;
const byGroup = new Map<number, Map<string, RunningWork>>();
let counter = 0;

interface WorkInput {
  kind: WorkKind;
  asker: string;
  request: string;
  steer?: SteerTarget;
}

function addWork(chatId: number, id: string, input: WorkInput, waiting: boolean, now: number): void {
  const request = input.request.replace(/\s+/g, ' ').trim();
  const group = byGroup.get(chatId) ?? new Map<string, RunningWork>();
  byGroup.set(chatId, group);
  group.set(id, {
    id,
    kind: input.kind,
    ...(waiting ? { waiting: true } : {}),
    ...(input.steer ? { steer: input.steer } : {}),
    asker: input.asker,
    request: request.length > 160 ? `${request.slice(0, 157)}…` : request,
    startedAt: now,
    actions: [],
  });
}

export function startWork(chatId: number, input: WorkInput, now = Date.now()): string {
  const id = `w${++counter}`;
  addWork(chatId, id, input, false, now);
  return id;
}

/** Lists a background job waiting in line (as `job-<id>`) until it starts or is dropped (endWorkById). */
export function noteWaitingJob(chatId: number, jobId: string, input: Omit<WorkInput, 'kind'>, now = Date.now()): void {
  addWork(chatId, `job-${jobId}`, { ...input, kind: 'background job' }, true, now);
}

/** The entry with this id in the group, running or waiting. */
export function findWork(chatId: number, id: string): RunningWork | undefined {
  return byGroup.get(chatId)?.get(id.trim().replace(/^\[|\]$/g, ''));
}

/** Removes an entry whichever group it is in (for waiting jobs, which are dropped by id). */
export function endWorkById(id: string): void {
  for (const chatId of [...byGroup.keys()]) endWork(chatId, id);
}

export function noteWorkAction(chatId: number, id: string, text: string, now = Date.now()): void {
  const work = byGroup.get(chatId)?.get(id);
  if (!work) return;
  work.actions.push({ at: now, text });
  if (work.actions.length > MAX_ACTIONS) work.actions.splice(0, work.actions.length - MAX_ACTIONS);
}

export function endWork(chatId: number, id: string): void {
  const group = byGroup.get(chatId);
  if (!group) return;
  group.delete(id);
  if (group.size === 0) byGroup.delete(chatId);
}

/** Everything else running or waiting in the group, oldest first. */
export function otherWork(chatId: number, exceptId?: string): RunningWork[] {
  return [...(byGroup.get(chatId)?.values() ?? [])].filter((w) => w.id !== exceptId).sort((a, b) => a.startedAt - b.startedAt);
}

function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 90 ? `${s} s ago` : `${Math.round(s / 60)} min ago`;
}

/** The other runs as a short list, or '' when nothing else is running. */
export function describeOtherWork(chatId: number, exceptId?: string, now = Date.now()): string {
  return otherWork(chatId, exceptId)
    .map((w) => {
      // The id is how steer_running_work names it; only runs that take messages get one.
      const id = w.steer ? `[${w.id}] ` : '';
      if (w.waiting) return `- ${id}${w.kind} for ${w.asker}, waiting in line since ${ago(now - w.startedAt)}: "${w.request}"`;
      const done = w.actions.length
        ? `done so far: ${w.actions.map((a) => `${a.text} (${ago(now - a.at)})`).join('; ')}`
        : 'no actions yet';
      return `- ${id}${w.kind} for ${w.asker}, started ${ago(now - w.startedAt)}: "${w.request}" (${done})`;
    })
    .join('\n');
}

// Tools that only look at things. Every other secretary tool changes something.
const READ_ONLY = new Set(['group_activity', 'run_command', 'view_image', 'fetch_file', 'Read', 'Grep', 'Glob', 'WebSearch', 'WebFetch']);
// Tools of the group's own MCP servers count as actions when their names say they change something.
const CHANGING_VERB = /^(buy|create|send|post|cancel|delete|remove|update|set|add|book|order|reply|forward|submit|edit|pin|publish|transfer|pay)/;
const KEY_FIELDS = ['name', 'title', 'text', 'question', 'caption', 'at', 'cron', 'path', 'file_name', 'instruction', 'description', 'service'];

function keyField(input: Record<string, unknown>): string {
  for (const key of KEY_FIELDS) {
    const value = input[key];
    if (typeof value === 'string' && value.trim()) {
      const text = value.replace(/\s+/g, ' ').trim();
      return ` "${text.length > 60 ? `${text.slice(0, 57)}…` : text}"`;
    }
  }
  return '';
}

/**
 * A one-line description of a tool call that changes something (for the other runs to see), or
 * undefined for calls that only read. `name` is the tool name without the secretary's prefix.
 */
export function describeToolAction(name: string, input: Record<string, unknown>): string | undefined {
  if (READ_ONLY.has(name)) return undefined;
  if (name === 'telegram') {
    const method = typeof input.method === 'string' ? input.method : '?';
    if (/^get/.test(method)) return undefined;
    const params = input.params && typeof input.params === 'object' ? (input.params as Record<string, unknown>) : {};
    return `telegram ${method}${keyField(params)}`;
  }
  const external = /^mcp__([^_]+(?:_[^_]+)*)__(.+)$/.exec(name);
  if (external) {
    if (!CHANGING_VERB.test(external[2])) return undefined;
    return `${external[1]} ${external[2]}${keyField(input)}`;
  }
  return `${name}${keyField(input)}`;
}
