/**
 * Plain-text transcript store, one folder per group.
 *
 *   DATA_DIR/groups/group_<id>/
 *     transcript/2026-11-26.txt   one line per message, every topic interleaved and tagged
 *     topics.json                 forum topic id -> name
 *     members.json                everyone seen speaking
 *     notes.md                    things the group asked the secretary to remember
 *     media.jsonl                 Telegram file ids of pictures, by message number
 *
 * Everything for a group lives in a single folder on purpose: a question asked
 * in one topic can be answered from what was said in any other topic.
 */

import * as fs from 'fs';
import * as path from 'path';
import { config } from '../config.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';

export const GENERAL_TOPIC = 'General';

// ── Paths ────────────────────────────────────────────────────────────

export function groupsRoot(): string {
  return path.join(config.DATA_DIR, 'groups');
}

export function groupDir(chatId: number): string {
  return path.join(groupsRoot(), `group_${Math.abs(chatId)}`);
}

function transcriptDir(chatId: number): string {
  return path.join(groupDir(chatId), 'transcript');
}

const preparedDirs = new Set<number>();

export function ensureGroupDir(chatId: number): void {
  if (preparedDirs.has(chatId) && fs.existsSync(transcriptDir(chatId))) return;
  const dir = groupDir(chatId);
  fs.mkdirSync(transcriptDir(chatId), { recursive: true });
  // Closed to "other" users: inside the sandbox every group runs as a different
  // Linux user, and only the owning group's user is let into this folder.
  fs.chmodSync(dir, 0o750);
  preparedDirs.add(chatId);
}

// ── Time ─────────────────────────────────────────────────────────────

let formatter: Intl.DateTimeFormat | null = null;

function getFormatter(): Intl.DateTimeFormat {
  if (!formatter) {
    const options: Intl.DateTimeFormatOptions = {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    };
    try {
      formatter = new Intl.DateTimeFormat('en-CA', { ...options, timeZone: config.SECRETARY_TIMEZONE });
    } catch {
      console.warn(`[Secretary] Unknown timezone "${config.SECRETARY_TIMEZONE}", using UTC`);
      formatter = new Intl.DateTimeFormat('en-CA', { ...options, timeZone: 'UTC' });
    }
  }
  return formatter;
}

/** Local day ("2026-11-26") and minute stamp ("2026-11-26 21:33") in the configured timezone. */
export function localTime(date: Date): { day: string; stamp: string } {
  const parts: Record<string, string> = {};
  for (const part of getFormatter().formatToParts(date)) {
    parts[part.type] = part.value;
  }
  const day = `${parts.year}-${parts.month}-${parts.day}`;
  return { day, stamp: `${day} ${parts.hour}:${parts.minute}` };
}

// ── Transcript lines ─────────────────────────────────────────────────

/** Keep each message on one physical line so grep results are whole messages. */
export function flatten(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/\n+/g, ' ⏎ ').trim();
}

export function appendTranscript(chatId: number, date: Date, body: string, topic?: string): void {
  ensureGroupDir(chatId);
  const { day, stamp } = localTime(date);
  const topicTag = topic ? ` [#${topic}]` : '';
  const line = `[${stamp}]${topicTag} ${flatten(body)}\n`;
  fs.appendFileSync(path.join(transcriptDir(chatId), `${day}.txt`), line, 'utf8');
}

// ── Deleted messages ─────────────────────────────────────────────────

/** "[stamp] [#topic] <author> [msg N, ...]: ..." : the head of a message line and its number. */
const MESSAGE_LINE = /^(\[[^\]]+\](?: \[#[^\]]*\])?) .*?\[msg (\d+)[,\]]/;

/**
 * Erases deleted messages from the record (owner, 3 Dec 2026): every line of message N (and its
 * edits) becomes "* msg N was deleted", with no author, words or media; its entry leaves
 * media.jsonl; and N is listed in deleted.jsonl (the sandbox sees it at /record/deleted.jsonl).
 * The group's recall index re-reads changed transcript files, so the text leaves search on its next
 * catch-up. Returns how many lines were erased.
 */
export function forgetMessages(chatId: number, ids: number[], by: string): number {
  const wanted = new Set(ids.filter((id) => Number.isInteger(id) && id > 0));
  if (!wanted.size) return 0;
  let files: string[];
  try {
    files = fs.readdirSync(transcriptDir(chatId)).filter((f) => /^\d{4}-\d{2}-\d{2}\.txt$/.test(f));
  } catch {
    return 0;
  }
  let erased = 0;
  // Synchronous on purpose: the recorder appends synchronously in this same process, so nothing
  // can be appended between the read and the rename below.
  for (const f of files) {
    const file = path.join(transcriptDir(chatId), f);
    const text = fs.readFileSync(file, 'utf8');
    if (![...wanted].some((id) => text.includes(`[msg ${id}`) || text.includes(`reply to msg ${id} by `))) continue;
    let hits = 0;
    const lines = text.split('\n').map((line) => {
      const m = MESSAGE_LINE.exec(line);
      if (!m) return line;
      if (wanted.has(Number(m[2]))) {
        hits++;
        return `${m[1]} * msg ${m[2]} was deleted`;
      }
      // A reply that quoted part of it (Telegram's quote): the quote goes, the reply stays.
      const replied = /reply to msg (\d+) by /.exec(line);
      if (replied && wanted.has(Number(replied[1])) && line.includes(']: (quoting "')) {
        hits++;
        return line.replace(/\]: \(quoting ".*?"\) /, ']: (quote removed) ');
      }
      return line;
    });
    if (hits) {
      atomicWriteFileSync(file, lines.join('\n'));
      erased += hits;
    }
  }
  try {
    const media = fs.readFileSync(mediaPath(chatId), 'utf8').split('\n').filter(Boolean);
    const kept = media.filter((l) => {
      try {
        return !wanted.has((JSON.parse(l) as MediaEntry).msg);
      } catch {
        return true;
      }
    });
    if (kept.length !== media.length) atomicWriteFileSync(mediaPath(chatId), kept.map((l) => `${l}\n`).join(''));
  } catch {
    // no media index yet
  }
  ensureGroupDir(chatId);
  const at = new Date().toISOString();
  fs.appendFileSync(path.join(groupDir(chatId), 'deleted.jsonl'), [...wanted].map((msg) => `${JSON.stringify({ msg, at, by: flatten(by) })}\n`).join(''), 'utf8');
  return erased;
}

/** One message as the record has it now (its latest edit). */
export interface RecordedMessage {
  id: number;
  stamp: string;
  topic?: string;
  /** "Name (@username)" as recorded. */
  author: string;
  text: string;
}

const MESSAGE_PARTS = /^\[([^\]]+)\](?: \[#([^\]]*)\])? (.*?) \[msg (\d+)[^\]]*\]: ?(.*)$/;

/** Every message still in the record, oldest first (an edited message keeps its place, with its latest text). */
export function recordedMessages(chatId: number): RecordedMessage[] {
  let files: string[];
  try {
    files = fs.readdirSync(transcriptDir(chatId)).filter((f) => /^\d{4}-\d{2}-\d{2}\.txt$/.test(f)).sort();
  } catch {
    return [];
  }
  const byId = new Map<number, RecordedMessage>();
  for (const f of files) {
    for (const line of fs.readFileSync(path.join(transcriptDir(chatId), f), 'utf8').split('\n')) {
      const m = MESSAGE_PARTS.exec(line);
      if (!m) continue;
      const id = Number(m[4]);
      const found = byId.get(id);
      if (found) found.text = m[5];
      else byId.set(id, { id, stamp: m[1], topic: m[2] || undefined, author: m[3], text: m[5] });
    }
  }
  return [...byId.values()];
}

export interface ForgetFilter {
  /** The last n that match the rest. */
  last?: number;
  /** Only in this topic (name as recorded; '' = General). */
  topic?: string;
  /** Written by this person: "@username" or a name, ignoring case. */
  author?: string;
  /** The text contains this, ignoring case. */
  word?: string;
  /** The text matches this pattern (case-insensitive). */
  regex?: RegExp;
  /** Never these (e.g. the /forget command itself). */
  except?: number[];
}

/** The recorded messages a /forget filter picks, oldest first. */
export function pickMessages(chatId: number, filter: ForgetFilter): RecordedMessage[] {
  const author = filter.author?.trim().toLowerCase();
  const word = filter.word?.toLowerCase();
  const except = new Set(filter.except ?? []);
  let picked = recordedMessages(chatId).filter((m) => {
    if (except.has(m.id)) return false;
    if (filter.topic !== undefined && (m.topic ?? '') !== filter.topic) return false;
    if (author) {
      const a = m.author.toLowerCase();
      if (author.startsWith('@') ? !a.includes(`(${author})`) : !a.includes(author)) return false;
    }
    if (word && !m.text.toLowerCase().includes(word)) return false;
    if (filter.regex && !filter.regex.test(m.text)) return false;
    return true;
  });
  if (filter.last !== undefined) picked = picked.slice(-filter.last);
  return picked;
}

// ── Media index ──────────────────────────────────────────────────────

/**
 * Telegram file ids of the pictures and files posted in the group, so the
 * secretary can look at or open one later by its message number. The transcript
 * itself only says "[photo]" or "[file: x]". Kept in media.jsonl, one JSON object per line.
 */
export interface MediaEntry {
  msg: number;
  fileId: string;
  mediaType: string;
  /** For files other than pictures: the name to save it under, and its size in bytes. */
  fileName?: string;
  size?: number;
}

function mediaPath(chatId: number): string {
  return path.join(groupDir(chatId), 'media.jsonl');
}

export function recordMedia(chatId: number, entry: MediaEntry): void {
  ensureGroupDir(chatId);
  fs.appendFileSync(mediaPath(chatId), `${JSON.stringify(entry)}\n`, 'utf8');
}

/** The picture posted as this message, if one was recorded (the latest wins after an edit). */
export function findMedia(chatId: number, messageId: number): MediaEntry | undefined {
  let lines: string[];
  try {
    lines = fs.readFileSync(mediaPath(chatId), 'utf8').split('\n');
  } catch {
    return undefined;
  }
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes(`"msg":${messageId},`)) continue;
    try {
      const entry = JSON.parse(lines[i]) as MediaEntry;
      if (entry.msg === messageId) return entry;
    } catch {
      // a torn line from a crash; keep looking
    }
  }
  return undefined;
}

function listTranscriptFiles(chatId: number): string[] {
  try {
    return fs
      .readdirSync(transcriptDir(chatId))
      .filter((name) => /^\d{4}-\d{2}-\d{2}\.txt$/.test(name))
      .sort();
  } catch {
    return [];
  }
}

const MAX_SCAN_BYTES = 3_000_000;

/**
 * Recent transcript to place directly in a prompt.
 *
 * Most of the budget goes to the latest messages across the whole group;
 * the rest reaches further back for the topic the question was asked in,
 * so a busy neighbouring topic cannot crowd out the local conversation.
 */
export function recentContext(chatId: number, maxChars: number, topic?: string): string {
  const files = listTranscriptFiles(chatId).reverse();
  const dir = transcriptDir(chatId);

  const groupBudget = topic ? Math.floor(maxChars * 0.65) : maxChars;
  const topicMarker = topic ? `] [#${topic}] ` : null;

  const picked: string[] = [];
  let used = 0;
  let scanned = 0;
  let groupPhase = true;

  outer: for (const file of files) {
    let content: string;
    try {
      content = fs.readFileSync(path.join(dir, file), 'utf8');
    } catch {
      continue;
    }
    scanned += content.length;

    const lines = content.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (!line) continue;

      if (groupPhase && used + line.length > groupBudget) {
        if (!topicMarker) break outer;
        groupPhase = false;
      }
      if (!groupPhase) {
        if (!line.includes(topicMarker!)) continue;
        if (used + line.length > maxChars) break outer;
      }

      picked.push(line);
      used += line.length + 1;
    }

    if (scanned > MAX_SCAN_BYTES) break;
  }

  return picked.reverse().join('\n');
}

export interface TranscriptStats {
  days: number;
  firstDay?: string;
  lastDay?: string;
  bytes: number;
}

export function transcriptStats(chatId: number): TranscriptStats {
  const files = listTranscriptFiles(chatId);
  let bytes = 0;
  for (const file of files) {
    try {
      bytes += fs.statSync(path.join(transcriptDir(chatId), file)).size;
    } catch {
      // ignore files that vanish mid-scan
    }
  }
  return {
    days: files.length,
    firstDay: files[0]?.replace('.txt', ''),
    lastDay: files[files.length - 1]?.replace('.txt', ''),
    bytes,
  };
}

// ── Topics ───────────────────────────────────────────────────────────

type TopicMap = Record<string, { name: string; updatedAt: string }>;
const topicCache = new Map<number, TopicMap>();

function topicsPath(chatId: number): string {
  return path.join(groupDir(chatId), 'topics.json');
}

function loadTopics(chatId: number): TopicMap {
  let topics = topicCache.get(chatId);
  if (!topics) {
    try {
      topics = JSON.parse(fs.readFileSync(topicsPath(chatId), 'utf8')) as TopicMap;
    } catch {
      topics = {};
    }
    topicCache.set(chatId, topics);
  }
  return topics;
}

/** Topic names end up inside "[#name]" tags, so strip anything that would break the tag. */
export function cleanTopicName(name: string): string {
  return name.replace(/[\[\]\r\n]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 64) || 'Untitled';
}

export function getTopicName(chatId: number, threadId: number): string | undefined {
  return loadTopics(chatId)[String(threadId)]?.name;
}

export function setTopicName(chatId: number, threadId: number, rawName: string): void {
  const name = cleanTopicName(rawName);
  const topics = loadTopics(chatId);
  if (topics[String(threadId)]?.name === name) return;
  topics[String(threadId)] = { name, updatedAt: new Date().toISOString() };
  ensureGroupDir(chatId);
  atomicWriteFileSync(topicsPath(chatId), JSON.stringify(topics, null, 2));
}

/** Thread id of a topic by its name ("#Off topic", "off topic"); 0 for General. */
export function findTopicId(chatId: number, name: string): number | undefined {
  const wanted = name.replace(/^#/, '').trim().toLowerCase();
  if (!wanted) return undefined;
  if (wanted === GENERAL_TOPIC.toLowerCase()) return 0;
  for (const [id, topic] of Object.entries(loadTopics(chatId))) {
    if (topic.name.toLowerCase() === wanted) return Number(id);
  }
  return undefined;
}

export function listTopicNames(chatId: number): string[] {
  return Object.values(loadTopics(chatId)).map((t) => t.name);
}

// ── Members ──────────────────────────────────────────────────────────

interface Member {
  name: string;
  username?: string;
  firstSeen: string;
  lastSeen: string;
  /** Exact time of their latest message (ISO 8601), used for "what did I miss". */
  lastMessageAt?: string;
  messages: number;
}

type MemberMap = Record<string, Member>;
const memberCache = new Map<number, MemberMap>();
const dirtyMembers = new Set<number>();
let memberFlushTimer: ReturnType<typeof setInterval> | null = null;

/** A member who has spoken in the group, by @username or display name. */
export function findMember(chatId: number, query: string): { id: number; name: string; username?: string } | undefined {
  const wanted = query.replace(/^@/, '').trim().toLowerCase();
  if (!wanted) return undefined;
  const members = Object.entries(loadMembers(chatId));
  const hit =
    members.find(([, m]) => m.username?.toLowerCase() === wanted) ?? members.find(([, m]) => m.name.toLowerCase() === wanted);
  return hit ? { id: Number(hit[0]), name: hit[1].name, username: hit[1].username } : undefined;
}

export function memberName(chatId: number, userId: number): string {
  const member = loadMembers(chatId)[String(userId)];
  if (!member) return `user ${userId}`;
  return member.username ? `${member.name} (@${member.username})` : member.name;
}

/** A member's name and username from the bot's record, or undefined. */
export function memberInfo(chatId: number, userId: number): { name: string; username?: string } | undefined {
  const member = loadMembers(chatId)[String(userId)];
  return member ? { name: member.name, username: member.username } : undefined;
}

/** When a member was first seen writing in the group (local day) and how many messages they wrote. */
export function memberHistory(chatId: number, userId: number): { firstSeen: string; messages: number } | undefined {
  const member = loadMembers(chatId)[String(userId)];
  if (!member) return undefined;
  return { firstSeen: member.firstSeen, messages: member.messages };
}

function membersPath(chatId: number): string {
  return path.join(groupDir(chatId), 'members.json');
}

function loadMembers(chatId: number): MemberMap {
  let members = memberCache.get(chatId);
  if (!members) {
    try {
      members = JSON.parse(fs.readFileSync(membersPath(chatId), 'utf8')) as MemberMap;
    } catch {
      members = {};
    }
    memberCache.set(chatId, members);
  }
  return members;
}

/** Counts a message for a member and returns when they last wrote before this one. */
export function noteMember(
  chatId: number,
  user: { id: number; name: string; username?: string },
  date: Date,
): Date | undefined {
  const members = loadMembers(chatId);
  const day = localTime(date).day;
  const existing = members[String(user.id)];
  let previous: Date | undefined;
  if (existing) {
    previous = existing.lastMessageAt ? new Date(existing.lastMessageAt) : undefined;
    existing.name = user.name;
    existing.username = user.username;
    existing.lastSeen = day;
    existing.lastMessageAt = date.toISOString();
    existing.messages += 1;
  } else {
    members[String(user.id)] = {
      name: user.name,
      username: user.username,
      firstSeen: day,
      lastSeen: day,
      lastMessageAt: date.toISOString(),
      messages: 1,
    };
  }

  dirtyMembers.add(chatId);
  if (!memberFlushTimer) {
    memberFlushTimer = setInterval(flushMembers, 30_000);
    memberFlushTimer.unref();
  }
  return previous;
}

/** Member files are rewritten at most every 30 seconds, and once more on shutdown. */
export function flushMembers(): void {
  for (const chatId of dirtyMembers) {
    try {
      ensureGroupDir(chatId);
      atomicWriteFileSync(membersPath(chatId), JSON.stringify(loadMembers(chatId), null, 2));
    } catch (err) {
      console.error(`[Secretary] Failed to write members for ${chatId}:`, (err as Error).message);
    }
  }
  dirtyMembers.clear();
}

// ── Notes ────────────────────────────────────────────────────────────

/**
 * How much of the notes goes into every prompt. Notes are what the group asked the secretary to
 * remember (each at most 1,000 characters), so the budget is generous; past it the oldest are
 * left out and the prompt says so, with where to read them.
 */
const NOTES_PROMPT_CHARS = 30_000;

function notesPath(chatId: number): string {
  return path.join(groupDir(chatId), 'notes.md');
}

export function appendNote(chatId: number, note: string, savedBy: string): void {
  ensureGroupDir(chatId);
  const { stamp } = localTime(new Date());
  fs.appendFileSync(notesPath(chatId), `- [${stamp}] (asked by ${flatten(savedBy)}) ${flatten(note)}\n`, 'utf8');
}

export interface Note {
  /** 1-based position in notes.md, as shown to the secretary ("#3"). */
  number: number;
  /** Who asked for it, as written: a person's label or "hook <name>". */
  askedBy: string;
  text: string;
  line: string;
}

const NOTE_LINE = /^- \[[^\]]*\] \(asked by (.*?)\) (.*)$/;

export function listNotes(chatId: number): Note[] {
  let raw: string;
  try {
    raw = fs.readFileSync(notesPath(chatId), 'utf8');
  } catch {
    return [];
  }
  return raw
    .split('\n')
    .filter((line) => line.trim())
    .map((line, i) => {
      const match = line.match(NOTE_LINE);
      return { number: i + 1, askedBy: match?.[1] ?? '', text: match?.[2] ?? line.replace(/^- /, ''), line };
    });
}

function writeNotes(chatId: number, notes: Note[]): void {
  ensureGroupDir(chatId);
  atomicWriteFileSync(notesPath(chatId), notes.map((n) => n.line).join('\n') + (notes.length ? '\n' : ''));
}

/** Put back an earlier copy of the notes (full lines, as listNotes gives them), e.g. to undo a change. */
export function restoreNoteLines(chatId: number, lines: string[]): void {
  ensureGroupDir(chatId);
  atomicWriteFileSync(notesPath(chatId), lines.join('\n') + (lines.length ? '\n' : ''));
}

/** Remove notes by number. Returns the ones removed. */
export function removeNotes(chatId: number, numbers: number[]): Note[] {
  const notes = listNotes(chatId);
  const wanted = new Set(numbers);
  writeNotes(chatId, notes.filter((n) => !wanted.has(n.number)));
  return notes.filter((n) => wanted.has(n.number));
}

/** Replace a note's text, keeping its place; it is stamped as edited now, by whom. */
export function editNote(chatId: number, number: number, text: string, editedBy: string): Note | undefined {
  const notes = listNotes(chatId);
  const note = notes.find((n) => n.number === number);
  if (!note) return undefined;
  const { stamp } = localTime(new Date());
  note.line = `- [${stamp}] (asked by ${note.askedBy || flatten(editedBy)}) ${flatten(text)} (edited by ${flatten(editedBy)})`;
  note.text = flatten(text);
  writeNotes(chatId, notes);
  return note;
}

/** The most recent notes, numbered so they can be edited, trimmed to what is reasonable to put in every prompt. */
export function readNotes(chatId: number): string {
  const notes = listNotes(chatId)
    .map((n) => `#${n.number} ${n.line}`)
    .join('\n');
  if (notes.length <= NOTES_PROMPT_CHARS) return notes;
  const tail = notes.slice(-NOTES_PROMPT_CHARS);
  const shown = tail.slice(tail.indexOf('\n') + 1);
  const firstShown = Number(/^#(\d+) /.exec(shown)?.[1] ?? 1);
  // Never drop notes silently: the secretary must know there are more, and where they are.
  return `(Notes #1 to #${firstShown - 1} are older and not shown here. Read notes.md in the record for them, and remove or merge outdated notes to make room.)\n${shown}`;
}

// ── Lifecycle ────────────────────────────────────────────────────────

function forgetCaches(chatId: number): void {
  preparedDirs.delete(chatId);
  topicCache.delete(chatId);
  memberCache.delete(chatId);
  dirtyMembers.delete(chatId);
}

/** Move a group's folder when Telegram gives the chat a new id (group -> supergroup upgrade). */
export function migrateGroupData(oldChatId: number, newChatId: number): void {
  flushMembers();
  const from = groupDir(oldChatId);
  const to = groupDir(newChatId);
  forgetCaches(oldChatId);
  forgetCaches(newChatId);
  if (!fs.existsSync(from) || fs.existsSync(to)) return;
  fs.mkdirSync(groupsRoot(), { recursive: true });
  fs.renameSync(from, to);
}

export function deleteGroupData(chatId: number): void {
  forgetCaches(chatId);
  fs.rmSync(groupDir(chatId), { recursive: true, force: true });
}

// ── Whole days and digests ───────────────────────────────────────────

/** Every day that has a transcript, oldest first ("2026-11-26"). */
export function listTranscriptDays(chatId: number): string[] {
  return listTranscriptFiles(chatId).map((name) => name.replace('.txt', ''));
}

export function readTranscriptDay(chatId: number, day: string): string {
  try {
    return fs.readFileSync(path.join(transcriptDir(chatId), `${day}.txt`), 'utf8');
  } catch {
    return '';
  }
}

function digestDir(chatId: number): string {
  return path.join(groupDir(chatId), 'digests');
}

export function digestPath(chatId: number, day: string): string {
  return path.join(digestDir(chatId), `${day}.md`);
}

export function listDigestDays(chatId: number): string[] {
  try {
    return fs
      .readdirSync(digestDir(chatId))
      .filter((name) => /^\d{4}-\d{2}-\d{2}\.md$/.test(name))
      .map((name) => name.replace('.md', ''))
      .sort();
  } catch {
    return [];
  }
}

/** The most recent digests that fit in `maxChars`, oldest first, for placing in a prompt. */
export function readRecentDigests(chatId: number, maxChars: number): string {
  const picked: string[] = [];
  let used = 0;
  for (const day of listDigestDays(chatId).reverse()) {
    let text: string;
    try {
      text = fs.readFileSync(digestPath(chatId, day), 'utf8').trim();
    } catch {
      continue;
    }
    if (used + text.length > maxChars) break;
    picked.push(text);
    used += text.length + 2;
  }
  return picked.reverse().join('\n\n');
}
