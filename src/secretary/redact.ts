/**
 * Deleted messages leave the record.
 *
 * When the bot deletes a message in the group (a hook's "delete", a scheduled script's
 * "delete", the telegram tool's deleteMessage/deleteMessages, or /unsend), the message's
 * text is blanked in the transcript: every line carrying that msg number as its own header
 * (the original and any EDITED versions, which may be on other days) keeps its header (time,
 * topic, sender, msg number, reply link) so threads stay readable, and its body becomes
 * "[deleted]". Replies that quoted it lose the quoted snippet. The picture or file index
 * (media.jsonl) forgets it, so view_image/fetch_file cannot reopen it either.
 *
 * Each redacted msg number is also listed in deleted.jsonl in the group folder, which the
 * workspace sees as $RECORD/deleted.jsonl: copies made there (the recall index, eval traces)
 * use it to drop the same messages.
 *
 * Every write is a whole-file temp write + rename. The bot appends to the transcript only
 * from this process and only with synchronous calls, so nothing can be appended between the
 * read and the rename here; readers in the workspace see either the old or the new file.
 */

import * as fs from 'fs';
import * as path from 'path';
import { groupDir } from './transcript.js';

export const DELETED_BODY = '[deleted]';

/** "[2026-12-03 16:43] [#Parvez] Parvez (@haenemn) [msg 35479, reply to msg 1 by X, EDITED]: text" */
const HEADER = /^(\[\d{4}-\d\d-\d\d \d\d:\d\d\](?: \[#[^\]]*\])? )(.*?) \[msg (\d+)((?:, [^\]]*)?)\]: (.*)$/;
const QUOTE = /^\(quoting ".*?"\) /;

function transcriptDir(chatId: number): string {
  return path.join(groupDir(chatId), 'transcript');
}

function deletedPath(chatId: number): string {
  return path.join(groupDir(chatId), 'deleted.jsonl');
}

function writeAtomically(file: string, data: string): void {
  let mode: number | undefined;
  try {
    mode = fs.statSync(file).mode & 0o777;
  } catch {
    // new file
  }
  const tmp = `${file}.redact-${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, data, { encoding: 'utf8', mode });
    if (mode !== undefined) fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, file);
  } catch (error) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw error;
  }
}

export interface ParsedLine {
  prefix: string;
  author: string;
  msg: number;
  meta: string;
  body: string;
}

/** The header of a recorded message line, or undefined for events and anything else. */
export function parseLine(line: string): ParsedLine | undefined {
  const m = HEADER.exec(line);
  if (!m) return undefined;
  return { prefix: m[1], author: m[2], msg: Number(m[3]), meta: m[4], body: m[5] };
}

/** One line with the given msg numbers blanked; unchanged if it is not about them. */
export function redactLine(line: string, ids: ReadonlySet<number>): string {
  const p = parseLine(line);
  if (!p) return line;
  if (ids.has(p.msg)) {
    if (p.body === DELETED_BODY) return line;
    return `${p.prefix}${p.author} [msg ${p.msg}${p.meta}]: ${DELETED_BODY}`;
  }
  // A reply that quoted part of a deleted message keeps the reply link, not the quote.
  const reply = /reply to msg (\d+) /.exec(p.meta);
  if (reply && ids.has(Number(reply[1])) && QUOTE.test(p.body)) {
    return `${p.prefix}${p.author} [msg ${p.msg}${p.meta}]: ${p.body.replace(QUOTE, '(quoting a deleted message) ')}`;
  }
  return line;
}

function listDays(chatId: number): string[] {
  try {
    return fs.readdirSync(transcriptDir(chatId)).filter((n) => /^\d{4}-\d{2}-\d{2}\.txt$/.test(n)).sort();
  } catch {
    return [];
  }
}

export interface RedactResult {
  /** Message lines blanked (originals and edits). */
  lines: number;
  /** Day files rewritten. */
  files: string[];
}

/** Blank these messages everywhere in the group's record and list them in deleted.jsonl. */
export function redactMessages(chatId: number, ids: Iterable<number>, by: string): RedactResult {
  const set = new Set([...ids].filter((id) => Number.isInteger(id) && id > 0));
  const result: RedactResult = { lines: 0, files: [] };
  if (!set.size) return result;
  const dir = transcriptDir(chatId);
  const needles = [...set].map((id) => `msg ${id}`);
  for (const name of listDays(chatId)) {
    const file = path.join(dir, name);
    let content: string;
    try {
      content = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    if (!needles.some((n) => content.includes(n))) continue;
    let changed = 0;
    const out = content.split('\n').map((line) => {
      const next = redactLine(line, set);
      if (next !== line) changed++;
      return next;
    });
    if (!changed) continue;
    writeAtomically(file, out.join('\n'));
    result.lines += changed;
    result.files.push(name);
  }
  forgetMedia(chatId, set);
  const at = new Date().toISOString();
  fs.mkdirSync(groupDir(chatId), { recursive: true });
  fs.appendFileSync(deletedPath(chatId), [...set].map((msg) => `${JSON.stringify({ msg, at, by })}\n`).join(''), 'utf8');
  return result;
}

/** Drop the picture/file entries of these messages, so they cannot be reopened. */
function forgetMedia(chatId: number, ids: ReadonlySet<number>): void {
  const file = path.join(groupDir(chatId), 'media.jsonl');
  let content: string;
  try {
    content = fs.readFileSync(file, 'utf8');
  } catch {
    return;
  }
  const lines = content.split('\n');
  const kept = lines.filter((line) => {
    const m = /"msg":(\d+),/.exec(line);
    return !(m && ids.has(Number(m[1])));
  });
  if (kept.length !== lines.length) writeAtomically(file, kept.join('\n'));
}

/** The msg numbers listed as deleted so far. */
export function deletedIds(chatId: number): Set<number> {
  const ids = new Set<number>();
  let content = '';
  try {
    content = fs.readFileSync(deletedPath(chatId), 'utf8');
  } catch {
    return ids;
  }
  for (const line of content.split('\n')) {
    const m = /"msg":(\d+)/.exec(line);
    if (m) ids.add(Number(m[1]));
  }
  return ids;
}

/** Who wrote this message, as recorded ("Name (@user)"), if the record has it. */
export function recordedAuthor(chatId: number, id: number): string | undefined {
  const needle = `[msg ${id}`;
  for (const name of listDays(chatId).reverse()) {
    let content: string;
    try {
      content = fs.readFileSync(path.join(transcriptDir(chatId), name), 'utf8');
    } catch {
      continue;
    }
    if (!content.includes(needle)) continue;
    for (const line of content.split('\n')) {
      const p = parseLine(line);
      if (p && p.msg === id) return p.author;
    }
  }
  return undefined;
}

/** The msg numbers a successful deleteMessage/deleteMessages call removed, for this chat. */
export function deletedByCall(method: string, payload: Record<string, unknown>, chatId: number): number[] {
  if (method !== 'deleteMessage' && method !== 'deleteMessages') return [];
  if (payload.chat_id !== undefined && Number(payload.chat_id) !== chatId && String(payload.chat_id) !== String(chatId)) return [];
  if (method === 'deleteMessage') {
    const id = Number(payload.message_id);
    return Number.isInteger(id) ? [id] : [];
  }
  const list = payload.message_ids;
  return Array.isArray(list) ? list.map(Number).filter((n) => Number.isInteger(n)) : [];
}

/**
 * "/unsend", "/unsend@bot", "/unsend 123 456" (also "/forget" used the same way): the msg numbers given,
 * if any; undefined if it is not that command. "/forget" alone or with words ("/forget confirm") stays the
 * owner's command that erases the whole record, so the alias only counts with msg numbers or as a reply
 * (`alias` tells the caller to check for the reply).
 */
export function unsendCommandOf(text: string | undefined, botUsername?: string): { ids: number[]; alias: boolean } | undefined {
  if (!text) return undefined;
  const m = /^\/(unsend|forget)(?:@(\w+))?(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!m) return undefined;
  if (m[2] && botUsername && m[2].toLowerCase() !== botUsername.toLowerCase()) return undefined;
  const alias = m[1].toLowerCase() === 'forget';
  const words = (m[3] ?? '').split(/[\s,]+/).filter(Boolean);
  const numbers = words.map((s) => s.replace(/^#/, '').replace(/^.*\/(\d+)$/, '$1'));
  if (alias && numbers.some((s) => !/^\d+$/.test(s))) return undefined;
  const ids = numbers.filter((s) => /^\d+$/.test(s)).map(Number);
  return { ids: [...new Set(ids)].slice(0, 20), alias };
}
