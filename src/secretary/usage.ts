/**
 * Usage log: one line per Claude run, per group, so the owner can see who is
 * using how much. Costs are what the same work would cost at API prices; on a
 * subscription they are a measure of how much of the plan was used, not a bill.
 */

import * as fs from 'fs';
import * as path from 'path';
import { groupDir } from './transcript.js';
import { describePlanLimits } from './plan-limits.js';
import { accountPlans, claudeAccounts, describeModelParks, describeRecentPicks } from './accounts.js';
import { failureOutcome, successOutcome, type RunOutcome, type RunTrace, type RunTraceFields } from './run-trace.js';

/**
 * One line of usage.jsonl. The fields after `turns` came later (Dec 2026) and are optional:
 * older lines lack them, and readers must not rely on them. Never message text or secrets.
 */
export interface UsageEntry extends RunTraceFields {
  /** ISO time the run finished. */
  t: string;
  kind: 'ask' | 'task' | 'hook' | 'digest' | 'job';
  userId?: number;
  name: string;
  /** For a failed run: the first 200 characters of its error, so a failure can be traced later. */
  error?: string;
  costUsd: number;
  seconds: number;
  turns: number;
  /** The question's message number (answers), or the message a job replies to. */
  msg?: number;
  /** Forum topic (message_thread_id) the question was asked in; absent in General / non-forum groups. */
  thread?: number;
  /** A job id or a schedule id. */
  ref?: string;
}

/** Who and what a run was for: the part of its usage line known before it runs. */
export type UsageBase = Pick<UsageEntry, 'kind' | 'userId' | 'name' | 'msg' | 'thread' | 'ref'>;

function compact<T extends object>(entry: T): T {
  return Object.fromEntries(Object.entries(entry).filter(([, value]) => value !== undefined)) as T;
}

/** The usage line for a run that finished (answered, or ended with nothing to post). */
export function usageOfRun(
  base: UsageBase,
  result: { costUsd?: number; turns?: number; durationMs: number; text?: string; trace?: RunTrace },
  now = new Date(),
): UsageEntry {
  const outcome: RunOutcome = successOutcome(result.trace, result.text);
  return compact({
    t: now.toISOString(),
    ...base,
    costUsd: result.costUsd ?? 0,
    seconds: Math.round(result.durationMs / 1000),
    turns: result.turns ?? 0,
    ...(result.trace ? result.trace.fields(outcome) : { outcome }),
  });
}

/** The usage line for a run that threw: out of usage, timed out, stopped or failed. */
export function usageOfFailure(base: UsageBase, trace: RunTrace, error: unknown, aborted: boolean, startedMs: number, now = new Date()): UsageEntry {
  return compact({
    t: now.toISOString(),
    ...base,
    costUsd: trace.costUsd ?? 0,
    seconds: Math.round((now.getTime() - startedMs) / 1000),
    turns: trace.turns ?? 0,
    ...trace.fields(failureOutcome(error, aborted)),
    error: (error instanceof Error ? error.message : String(error ?? '')).replace(/\s+/g, ' ').trim().slice(0, 200) || undefined,
  });
}

function filePath(chatId: number): string {
  return path.join(groupDir(chatId), 'usage.jsonl');
}

export function logUsage(chatId: number, entry: UsageEntry): void {
  try {
    fs.mkdirSync(groupDir(chatId), { recursive: true });
    fs.appendFileSync(filePath(chatId), JSON.stringify(entry) + '\n', 'utf8');
  } catch (error) {
    console.warn('[Usage] Could not write the usage log:', (error as Error).message);
  }
}

/**
 * A short readable title for a scheduled task, from its instruction text. Older usage lines
 * kept only the first 40 characters, so this also has to cope with a word cut in half.
 * "Follow internships/instructions.md in your workspace…" → "internships";
 * anything else → its first sentence or clause, cut at a word boundary with "…".
 */
export function taskTitle(text: string, max = 48): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const follow = /^(?:follow|run|read)\s+((?:[\w.-]+\/)*[\w.-]+)\/[\w.-]+\.md\b/i.exec(flat);
  if (follow) return follow[1].split('/').pop() as string;
  const clause = /^(.+?)(?:[:.;!?](?=\s|$)|\s\(|\s[-–—]\s)/.exec(flat)?.[1];
  if (clause && clause.length < flat.length && clause.length <= max) return clause;
  const beforeComma = /^(.{12,}?),\s/.exec(flat)?.[1];
  if (beforeComma && beforeComma.length <= max) return beforeComma;
  // Exactly 40 characters with no ending punctuation: an old line cut mid-word.
  const legacyCut = flat.length === 40 && !/[.!?)]$/.test(flat);
  if (flat.length <= max && !legacyCut) return flat;
  return cutAtWord(flat, max);
}

function cutAtWord(text: string, max: number): string {
  const slice = text.slice(0, Math.min(max, text.length));
  const space = slice.lastIndexOf(' ');
  const head = (space > 10 ? slice.slice(0, space) : slice).replace(/[\s,;:(@-]+$/, '');
  return `${head}…`;
}

export interface UsageRow {
  name: string;
  runs: number;
  costUsd: number;
  seconds: number;
}

/** Totals per person (and per kind of automatic run) over the last `days` days. */
export function summarizeUsage(chatId: number, days: number, now = new Date()): { rows: UsageRow[]; total: UsageRow } {
  const since = now.getTime() - days * 86_400_000;
  const byName = new Map<string, UsageRow>();
  const total: UsageRow = { name: 'Total', runs: 0, costUsd: 0, seconds: 0 };

  let lines: string[] = [];
  try {
    lines = fs.readFileSync(filePath(chatId), 'utf8').split('\n');
  } catch {
    // no usage yet
  }

  for (const line of lines) {
    if (!line) continue;
    let entry: UsageEntry;
    try {
      entry = JSON.parse(line) as UsageEntry;
    } catch {
      continue;
    }
    if (new Date(entry.t).getTime() < since) continue;

    // Scheduled tasks group by schedule id when there is one, so one schedule is one row.
    const key = entry.kind === 'task' ? `task:${entry.ref ?? entry.name}` : null;
    const label =
      entry.kind === 'digest'
        ? 'Daily digest'
        : entry.kind === 'task'
          ? `Scheduled task: ${taskTitle(entry.name)}${entry.ref ? ` [${entry.ref}]` : ''}`
          : entry.kind === 'hook'
            ? `Hooks (${entry.name})`
            : entry.name;
    const rowKey = key ?? label;
    const row = byName.get(rowKey) ?? { name: label, runs: 0, costUsd: 0, seconds: 0 };
    row.runs += 1;
    row.costUsd += entry.costUsd || 0;
    row.seconds += entry.seconds || 0;
    byName.set(rowKey, row);

    total.runs += 1;
    total.costUsd += entry.costUsd || 0;
    total.seconds += entry.seconds || 0;
  }

  return { rows: [...byName.values()].sort((a, b) => b.costUsd - a.costUsd), total };
}

export function formatUsage(chatId: number, days: number): string {
  const picks = describeRecentPicks();
  const parks = describeModelParks();
  const limits = describePlanLimits(new Date(), claudeAccounts().length, accountPlans()) + (picks ? `\n${picks}` : '') + (parks ? `\n${parks}` : '');
  const { rows, total } = summarizeUsage(chatId, days);
  if (!total.runs) return `${limits}\n\nNo Claude usage in this group in the last ${days} day(s).`;
  const line = (row: UsageRow) => `• ${row.name}: ${row.runs} run(s), about $${row.costUsd.toFixed(2)}, ${Math.round(row.seconds / 60)} min`;
  return [
    limits,
    '',
    `Claude usage in this group, last ${days} day(s):`,
    ...rows.map(line),
    '',
    `Total: ${total.runs} run(s), about $${total.costUsd.toFixed(2)}.`,
    'Dollar figures are API-price equivalents, a measure of plan usage rather than a bill.',
  ].join('\n');
}
