/**
 * Self-check before posting: a cheap pass over each draft final answer against the group's house
 * rules, on the small model, before (fix mode) or alongside (log mode) the post.
 *
 * Modes (SECRETARY_SELF_CHECK): off; log (default): the answer goes out at once, the check runs
 * beside it and only its verdict is logged, so the judge can be validated against real labels
 * before it is trusted; fix: the answer waits for the check (at most
 * SECRETARY_SELF_CHECK_TIMEOUT_MS, 5 s by default) and a fixed version replaces it when the
 * checker found a problem and its fix keeps every link, number and @mention of the draft.
 *
 * Fail-open everywhere: an error, a timeout, an unreadable reply or a fix that drops facts all
 * post the original draft. The checker only reads the draft; it never runs tools.
 */

import * as fs from 'fs';
import * as path from 'path';

export type SelfCheckMode = 'off' | 'log' | 'fix';

export type SelfCheckVerdict = 'pass' | 'fixed' | 'flagged' | 'error' | 'timeout' | 'skipped';

export interface SelfCheckContext {
  /** The group's house rules (and the bot-wide instructions), as the run saw them. */
  houseRules: string;
  question: string;
  asker: string;
  kind: 'answer' | 'job' | 'task';
  /** Tools the run called, by name, so claims of outside contact can be weighed. */
  toolsUsed: string[];
}

export interface SelfCheckResult {
  verdict: SelfCheckVerdict;
  /** The text to post: the draft, or the checker's fix. */
  text: string;
  /** Short issue codes, for the usage log (never message text). */
  issues: string[];
  ms: number;
  /** The fix the checker proposed (used or not), so log mode can be judged before fix mode is on. */
  proposed?: string;
}

/** Runs the small model once on a prompt and returns its text; aborts with the signal. */
export type CheckModel = (system: string, prompt: string, signal: AbortSignal) => Promise<string>;

export const ISSUE_CODES = ['language', 'format', 'note_number', 'markdown', 'outside_contact', 'other'] as const;

/** Drafts longer than this are checked but never rewritten: a rewrite would not fit the time budget. */
export const MAX_FIX_CHARS = 2500;

const NOTE_NUMBER = /\b(?:notes?|catatan)\s*#\s*\d+/i;
const TABLE_ROW = /^\s*\|.*\|\s*$/m;
const HEADING = /^#{1,6}\s+\S/m;

// Language (William, owner, 27 Nov msg 29765: "stop using assorted languages, answer in English for
// everyone", after per-person Chinese and Javanese requests). English vs Indonesian is not judged:
// answers in the asker's Indonesian were never objected to, so only other languages are flagged.
const CJK = /[぀-ヿ㐀-鿿가-힯]/g;
const LATIN_WORD = /[A-Za-zÀ-ɏ]+/g;
const JAVANESE = /\b(?:kula|sampun|nggih|inggih|panjenengan|menika|sakmenika|badhe|boten|dados|kaliyan|saking|wonten)\b/gi;
const NOT_PROSE = /https?:\/\/\S+|`[^`]*`|\[[^\]]*\]\([^)]*\)|_?\(\s*(?:Translation|Terjemahan)\s*:[\s\S]*?\)_?/gi;

/**
 * 'cjk' or 'javanese' when that is the main language of the text, else undefined. One CJK character
 * counts like one word, so a reading or a quoted name inside an English sentence does not count.
 */
export function otherLanguage(text: string): 'cjk' | 'javanese' | undefined {
  const prose = text.replace(NOT_PROSE, '');
  const cjk = (prose.match(CJK) ?? []).length;
  const words = (prose.match(LATIN_WORD) ?? []).length;
  if (cjk && cjk / (cjk + words) > 0.5) return 'cjk';
  if ((prose.match(JAVANESE) ?? []).length >= 3) return 'javanese';
  return undefined;
}

/** Problems a regex can see for sure, before any model is asked. */
export function codeIssues(draft: string, question = ''): string[] {
  const issues: string[] = [];
  const language = otherLanguage(draft);
  // Writing back in the language the asker used (or a reading/translation they asked for) is fine.
  if (language && otherLanguage(question) !== language) issues.push('language');
  if (NOTE_NUMBER.test(draft)) issues.push('note_number');
  if (TABLE_ROW.test(draft) || HEADING.test(draft)) issues.push('markdown');
  return issues;
}

export const CHECK_SYSTEM = `You check a Telegram bot's draft answer before it is posted in a group chat. You never answer the question yourself.

Flag ONLY these problems:
- format: the house rules require a layout (for example a callout quote block at the top) and the draft is longer than two or three lines but ignores it. One-line replies, link pointers and scheduled posts are exempt when the rules say so.
- note_number: the draft mentions a note by its number ("note #12").
- markdown: the draft uses a Markdown table (| a | b |) or a heading (# Title), which Telegram does not render.
- outside_contact: the draft says the bot sent a message, email, DM or call to someone outside the group, and nothing in the question shows that the asker approved that exact message.

Do not flag the language (it is checked separately), tone, length, wording, facts or anything else.

Reply with one JSON object and nothing else:
{"ok": true}
or
{"ok": false, "issues": ["format"], "fixed": "<the whole corrected draft>"}
"fixed" changes only what the issues need (layout, removing a note number, turning a table into bullets) and keeps every fact, link, number, @mention and emoji of the draft. Leave "fixed" out when the problem cannot be fixed by editing the text (outside_contact).`;

export function checkPrompt(draft: string, ctx: SelfCheckContext, allowFix: boolean): string {
  return [
    `<house_rules>\n${ctx.houseRules.trim() || '(none)'}\n</house_rules>`,
    `<run>kind: ${ctx.kind}; asked by ${ctx.asker}; tools used: ${[...new Set(ctx.toolsUsed)].slice(0, 40).join(', ') || 'none'}</run>`,
    `<question>\n${ctx.question.slice(0, 2000)}\n</question>`,
    `<draft>\n${draft}\n</draft>`,
    allowFix ? '' : 'This draft is too long to rewrite: never include "fixed".',
  ]
    .filter(Boolean)
    .join('\n\n');
}

interface CheckReply {
  ok: boolean;
  issues: string[];
  fixed?: string;
}

/** Reads the checker's JSON, or undefined when it is not a well-formed reply. */
export function parseReply(raw: string): CheckReply | undefined {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  try {
    const value = JSON.parse(raw.slice(start, end + 1)) as { ok?: unknown; issues?: unknown; fixed?: unknown };
    if (typeof value.ok !== 'boolean') return undefined;
    const issues = Array.isArray(value.issues)
      ? value.issues.map((issue) => String(issue)).map((issue) => ((ISSUE_CODES as readonly string[]).includes(issue) ? issue : 'other'))
      : [];
    const fixed = typeof value.fixed === 'string' && value.fixed.trim() ? value.fixed.trim() : undefined;
    return { ok: value.ok, issues: [...new Set(issues)], fixed };
  } catch {
    return undefined;
  }
}

const URL = /https?:\/\/[^\s)\]>]+/g;
const MENTION = /@[A-Za-z0-9_]{4,}/g;
const NUMBER = /\d+(?:[.,:]\d+)*/g;

/**
 * True when a fix may replace the draft: it keeps every link, @mention and number (except a
 * removed note number) and is not wildly shorter or longer.
 */
export function fixKeepsFacts(draft: string, fixed: string): boolean {
  const ratio = fixed.length / Math.max(1, draft.length);
  if (ratio < 0.6 || ratio > 1.8) return false;
  const withoutNoteNumbers = draft.replace(new RegExp(NOTE_NUMBER.source, 'gi'), '');
  for (const pattern of [URL, MENTION]) {
    for (const token of withoutNoteNumbers.match(pattern) ?? []) {
      if (!fixed.includes(token)) return false;
    }
  }
  // Numbers are compared as whole tokens: a substring check let a dropped "5" pass because "15"
  // or "2026" was still there (eval 2 Dec: 246 of 1556 dropped numbers slipped through).
  const fixedNumbers = new Set(fixed.match(NUMBER) ?? []);
  for (const token of withoutNoteNumbers.match(NUMBER) ?? []) {
    if (!fixedNumbers.has(token)) return false;
  }
  return true;
}

/** Strips note numbers when no model fix is available: "note #12" becomes "note". */
export function stripNoteNumbers(text: string): string {
  return text.replace(/\b(notes?|catatan)\s*#\s*\d+/gi, '$1');
}

/**
 * Checks one draft. Never throws: every failure returns the draft unchanged with a verdict that
 * says why. In log mode the result's text is always the draft.
 */
export async function selfCheck(
  draft: string,
  ctx: SelfCheckContext,
  opts: { mode: SelfCheckMode; timeoutMs: number; model: CheckModel },
): Promise<SelfCheckResult> {
  const started = Date.now();
  let proposed: string | undefined;
  const done = (verdict: SelfCheckVerdict, text: string, issues: string[] = []): SelfCheckResult => ({
    verdict,
    text: opts.mode === 'fix' ? text : draft,
    issues,
    ms: Date.now() - started,
    ...(proposed ? { proposed } : {}),
  });
  if (opts.mode === 'off' || !draft.trim()) return done('skipped', draft);

  const found = codeIssues(draft, ctx.question);
  const allowFix = draft.length <= MAX_FIX_CHARS;
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  try {
    const raw = await Promise.race([
      opts.model(CHECK_SYSTEM, checkPrompt(draft, ctx, allowFix), controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new TimeoutError()), opts.timeoutMs);
      }),
    ]);
    const reply = parseReply(raw);
    if (!reply) return codeOnly(found, draft, done, 'error');
    proposed = reply.fixed;
    const issues = [...new Set([...found, ...reply.issues])];
    if (reply.ok && !found.length) return done('pass', draft);
    if (reply.fixed && allowFix && fixKeepsFacts(draft, reply.fixed)) {
      return done('fixed', NOTE_NUMBER.test(reply.fixed) ? stripNoteNumbers(reply.fixed) : reply.fixed, issues);
    }
    return codeOnly(issues, draft, done, 'flagged');
  } catch (error) {
    return codeOnly(found, draft, done, error instanceof TimeoutError ? 'timeout' : 'error');
  } finally {
    if (timer) clearTimeout(timer);
    controller.abort();
  }
}

/** Without a usable model fix, only a note number is fixed (by a regex); the rest posts as drafted. */
function codeOnly(
  issues: string[],
  draft: string,
  done: (verdict: SelfCheckVerdict, text: string, issues?: string[]) => SelfCheckResult,
  fallback: SelfCheckVerdict,
): SelfCheckResult {
  if (issues.includes('note_number')) return done('fixed', stripNoteNumbers(draft), issues);
  return done(issues.length && fallback !== 'error' && fallback !== 'timeout' ? 'flagged' : fallback, draft, issues);
}

class TimeoutError extends Error {
  constructor() {
    super('self-check timed out');
  }
}

const CASE_LOG_MAX_BYTES = 1024 * 1024;

/**
 * One line per draft the check did not pass (flagged, fixed, error or timeout): the draft, the
 * proposed fix and whether that fix keeps every fact. Labelled offline before fix mode is switched
 * on (/work/evals/selfcheck_week). The draft is the bot's own answer, which the transcript holds
 * anyway; nothing a member wrote is stored. Past 1 MB the older half is dropped.
 */
export function selfCheckCase(draft: string, result: SelfCheckResult, now = new Date()): Record<string, unknown> | undefined {
  if (result.verdict === 'pass' || result.verdict === 'skipped') return undefined;
  return {
    t: now.toISOString(),
    verdict: result.verdict,
    issues: result.issues,
    ms: result.ms,
    draft,
    ...(result.proposed ? { proposed: result.proposed, keepsFacts: fixKeepsFacts(draft, result.proposed) } : {}),
  };
}

export function appendSelfCheckCase(file: string, entry: Record<string, unknown> | undefined): void {
  if (!entry) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (fs.existsSync(file) && fs.statSync(file).size > CASE_LOG_MAX_BYTES) {
      // Keep the newer half: old drafts (which may name people) do not pile up forever.
      const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
      fs.writeFileSync(file, lines.slice(Math.floor(lines.length / 2)).join('\n') + '\n', { mode: 0o600 });
    }
    fs.appendFileSync(file, JSON.stringify(entry) + '\n', { mode: 0o600 });
  } catch (error) {
    console.warn('[SelfCheck] Could not log a case:', (error as Error).message);
  }
}
