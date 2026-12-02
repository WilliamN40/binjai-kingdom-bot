/**
 * Prompt diet: put only what a question needs into each run's prompt.
 *
 * Until now every question carried all of the group's notes (cut at 30 000 characters, so the
 * oldest ones simply vanished), every hook and schedule in full, and every tool of every MCP
 * server. Here:
 * - notes: the safety and house-rule notes, the newest ones and the ones that share words with
 *   the question are shown in full; every other note is still listed, as one shortened line, so
 *   none disappears and the secretary can read it whole in notes.md;
 * - hooks and schedules: in full only when the question is about them, otherwise one short line each;
 * - MCP servers the question does not point at are deferred behind Claude Code's tool search
 *   (alwaysLoad false): their tools stay available, but their long descriptions are not sent until used.
 *
 * SECRETARY_PROMPT_DIET=false brings back the old behaviour everywhere.
 */

import type { Note } from './transcript.js';

/** Below this many characters the notes are shown whole: nothing worth saving. */
export const NOTES_FULL_CHARS = 12_000;
/** How many of the newest notes are always shown whole. */
const RECENT_NOTES = 6;
/** How many of the notes that best match the question are shown whole. */
const RELEVANT_NOTES = 8;
/** Length of the shortened line for every other note. */
const STUB_CHARS = 110;

/**
 * Notes that must always be shown whole: rules about contacting outsiders, where the bot may
 * post, answer format, members' own style rules and other owner/manager rules. Dropping one of
 * these could make an answer break a rule, so they are never shortened.
 */
const ALWAYS_NOTE =
  /outbound|outsider|outside the group|outside (?:of )?this group|never contact|never message|do(?:n't| not) contact|blocklist|bot-free|house rule|answer format|callout|quote\/reply|don't pad|tag ALL|no duplicate|owner only|owner-only|for everyone|group default|group-wide|\brule \([^)]{0,40}\b(?:owner|manager)\b/i;

/**
 * A note that reads like a rule or a limit (in English or Indonesian). Rules are worded in many ways,
 * so this errs wide: any note with a "never / don't / only / must / always / no ... / jangan /
 * harus / dilarang / tidak boleh"-style word is shown whole, never shortened.
 */
const RULE_LIKE =
  /\b(?:never|don'?t|do not|does not|must(?:n'?t)?|always|only|not allowed|no (?:more|posting|post|dm|dms|pin|pins|reply|replies|tag|tags|mention|calls?|messages?)|stop|avoid|forbid(?:den)?|ban(?:ned)?|block(?:ed)?|limit|rule|policy|permission|approve|approval|owner|manager|admin|privacy|private|secret|password|token|pay|wallet|sats?|money|jangan|harus|wajib|dilarang|tidak boleh|nggak boleh|gak boleh|ga boleh|cuma|hanya|selalu|aturan)\b/i;

/** A note that is someone's preference for their own answers. */
const PREFERENCE = /answers? (?:to|for)|repl(?:y|ies) to|replies|style|language|bahasa|gaya|caveman|voice|short|kept short|bullet|sentences|paragraph|mahiru/i;

const STOP = new Set(
  'the a an and or of to in on at for is are was be it this that with from by as not no yes do does did can will would should what who when where why how which i you he she we they me my your our their his her its im ive dont pls please bot sekre korporat binjai kingdom yg yang di ke dari dan atau ini itu aja aku gw gua lu lo kamu dong deh sih ya ga gak nggak udah sudah belum mau bisa ada apa kenapa gimana kapan siapa mana buat sama juga lagi'.split(
    ' ',
  ),
);

/** Lower-case words of 3+ letters (any script), without very common words. */
export function words(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}_-]{2,}/gu) ?? []).filter((w) => !STOP.has(w));
}

/** How well a note matches the question: rare shared words count more (BM25-like idf). */
function scoreNotes(notes: Note[], query: string): Map<number, number> {
  const q = new Set(words(query));
  const scores = new Map<number, number>();
  if (!q.size) return scores;
  const docs = notes.map((n) => new Set(words(n.text)));
  const df = new Map<string, number>();
  for (const doc of docs) for (const w of doc) if (q.has(w)) df.set(w, (df.get(w) ?? 0) + 1);
  notes.forEach((note, i) => {
    let s = 0;
    for (const w of q) if (docs[i].has(w)) s += Math.log(1 + notes.length / (df.get(w) ?? 1));
    if (s > 0) scores.set(note.number, s);
  });
  return scores;
}

/** What a preference note is about, so a later group-wide rule on the same point can override it. */
const PREFERENCE_POINTS: [point: string, pattern: RegExp][] = [
  ['language', /\blanguages?\b|\bbahasa\b|chinese|中文|mandarin|javanese|\bjawa\b|\bjawi\b|hokkien|\benglish\b|\binggris\b|translation|terjemah/i],
  ['length', /\bsentences?\b|\bkalimat\b|\bparagraph|\bparagraf|\bmax(?:imum)?\s+\d|caveman/i],
];
/** A note that sets a rule for the whole group (as opposed to one person's own answers). */
const GROUP_WIDE = /for everyone|everyone's|group default|group-wide|house rule|buat semua/i;
/** A note that is one person's own preference (it says it applies only to them). */
const OWN_ONLY = /applies only to|only to \w+(?:'s)? (?:own )?(?:questions|answers)|not the whole group|only for \w+|this applies only/i;

const NOTE_TIME = /^(?:- )?\[(\d{4}-\d\d-\d\d \d\d:\d\d)\]/;
function noteTime(n: Note): string {
  return NOTE_TIME.exec(n.line)?.[1] ?? '';
}
function pointsOf(text: string): string[] {
  return PREFERENCE_POINTS.filter(([, pattern]) => pattern.test(text)).map(([point]) => point);
}

export interface Override {
  /** The later group-wide note that overrides it. */
  by: number;
  /** The points it overrides; when that is all of the note's points, the note no longer applies. */
  points: string[];
  whole: boolean;
}

/**
 * Personal preference notes that a LATER group-wide note overrides on the same point (language,
 * length). Example: "answer sean in Chinese" (27 Nov 12:26) is overridden by William's "English for
 * everyone" (27 Nov 14:47); sean's "max 2 sentences" keeps its length part. Notes stay in
 * notes.md; this only changes how they are shown, so an old preference is not pinned in full next
 * to the rule that replaced it.
 */
export function overriddenNotes(notes: Note[]): Map<number, Override> {
  const groupRules = notes.filter((n) => GROUP_WIDE.test(n.text) && !OWN_ONLY.test(n.text)).map((n) => ({ n, t: noteTime(n), points: pointsOf(n.text) }));
  const out = new Map<number, Override>();
  for (const note of notes) {
    if (!OWN_ONLY.test(note.text) && !/\basked (?:on \S+ )?(?:for|that)\b/i.test(note.text)) continue;
    if (GROUP_WIDE.test(note.text) && !OWN_ONLY.test(note.text)) continue;
    const points = pointsOf(note.text);
    const t = noteTime(note);
    if (!points.length || !t) continue;
    let by = 0;
    const covered = new Set<string>();
    for (const rule of groupRules) {
      if (rule.n.number === note.number || !(rule.t > t)) continue;
      const shared = points.filter((p) => rule.points.includes(p));
      if (!shared.length) continue;
      for (const p of shared) covered.add(p);
      by = Math.max(by, rule.n.number);
    }
    if (by) out.set(note.number, { by, points: [...covered], whole: points.every((p) => covered.has(p)) });
  }
  return out;
}

export interface NoteSelection {
  text: string;
  full: number[];
  shortened: number[];
}

/**
 * The <notes> section for one question. Every note appears with its number (the note tools need
 * it); the ones that matter here are whole, the rest shortened to one line.
 */
export function selectNotes(notes: Note[], query: string, asker = ''): NoteSelection {
  const all = notes.map((n) => `#${n.number} ${n.line}`);
  if (all.join('\n').length <= NOTES_FULL_CHARS) return { text: all.join('\n'), full: notes.map((n) => n.number), shortened: [] };

  const keep = new Set<number>();
  // Guessed overrides only add a hint to a note; they never decide whether it is shown whole
  // (a wrong guess must not hide a rule that still applies).
  const overridden = overriddenNotes(notes);
  // Rules and limits are never shortened, however they are worded.
  for (const n of notes) if (ALWAYS_NOTE.test(n.text) || RULE_LIKE.test(n.text)) keep.add(n.number);
  // The asker's own preferences (language, length, style) apply to this answer: never shorten them.
  const handle = /@\w+/.exec(asker)?.[0]?.toLowerCase();
  if (handle) for (const n of notes) if (n.text.toLowerCase().includes(handle) && PREFERENCE.test(n.text)) keep.add(n.number);
  for (const n of notes.slice(-RECENT_NOTES)) keep.add(n.number);
  const ranked = [...scoreNotes(notes, query).entries()].sort((a, b) => b[1] - a[1]);
  let added = 0;
  for (const [number] of ranked) {
    if (added >= RELEVANT_NOTES) break;
    if (!keep.has(number)) added++;
    keep.add(number);
  }

  const shortened: number[] = [];
  const tag = (n: Note) => {
    const o = overridden.get(n.number);
    if (!o) return '';
    // A hint, not an order: the guess can be wrong, so the model decides from both notes.
    return ` [possibly superseded on ${o.points.join(' and ')} by the later group-wide note #${o.by}; read both and follow what the owner meant, asking if unsure]`;
  };
  const lines = notes.map((n) => {
    if (keep.has(n.number)) return `#${n.number} ${n.line}${tag(n)}`;
    shortened.push(n.number);
    const body = n.text.replace(/\s+/g, ' ');
    return `#${n.number} ${body.length > STUB_CHARS ? `${body.slice(0, STUB_CHARS).trimEnd()}…` : body}${tag(n)}`;
  });
  const header = shortened.length
    ? `(Notes that look unrelated to this question are shortened to one line ending in "…". Read notes.md in the record for the full text before relying on one, and before editing or removing it.)\n`
    : '';
  return { text: header + lines.join('\n'), full: notes.filter((n) => keep.has(n.number)).map((n) => n.number), shortened };
}

/** Words that mean a question is about hooks: then they are listed in full. */
const HOOK_TOPIC = /\bhooks?\b|\/hooks|\bdelet|\bhapus|\bkehapus|auto-?repl|\bpic\b|\bsticker|\bfilter|\bwhy (?:no|did)|\bkenapa\b|\bkok\b|\/\w+/i;
/** Words that mean a question is about schedules, reminders or scheduled scripts. */
const SCHEDULE_TOPIC = /schedul|remind|ingetin|ingatkan|\bcron\b|\bping|\bevery\b|\btiap\b|\bsetiap\b|\bdaily\b|\bnightly\b|\bweekly\b|\btask\b|\bscript|\bcancel|\bbatal|\bjam\b|o'?clock|\btomorrow\b|\bbesok\b/i;

function mentionsAny(text: string, names: string[]): boolean {
  const lower = text.toLowerCase();
  return names.some((name) => name.length >= 3 && lower.includes(name.toLowerCase()));
}

/** Short form of a hook or schedule line: the first part of its description only. */
export function shortLine(line: string, max = 140): string {
  return line.length > max ? `${line.slice(0, max).trimEnd()}…` : line;
}

/**
 * Below this many characters the hooks or schedules are always listed in full: shortening a
 * modest list saves little and risks the bot acting on an incomplete view of the automations.
 */
export const AUTOMATIONS_FULL_CHARS = 8_000;

/** Whether the hooks should be listed in full for this question (`listed`: their full text). */
export function wantsHooks(query: string, hookNames: string[], listed = ''): boolean {
  return listed.length <= AUTOMATIONS_FULL_CHARS || HOOK_TOPIC.test(query) || mentionsAny(query, hookNames);
}

/** Whether the schedules should be listed in full for this question (`listed`: their full text). */
export function wantsSchedules(query: string, scheduleIds: string[], listed = ''): boolean {
  return listed.length <= AUTOMATIONS_FULL_CHARS || SCHEDULE_TOPIC.test(query) || scheduleIds.some((id) => new RegExp(`\\b${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(query));
}

/** Words that point at one of the usual MCP servers, so its tools are loaded up front. */
const SERVER_TOPICS: Record<string, RegExp> = {
  gmaps: /\bmaps?\b|route|direction|restaurant|restoran|makan|food|lunch|dinner|cafe|kopi|coffee|halal|place|tempat|near|deket|dekat|weather|cuaca|review|open(?:ing)? hours|buka/i,
  gmail: /e-?mail|gmail|inbox|\bmail\b|surat/i,
  sggov: /weather|cuaca|hujan|rain|\bbus\b|\bmrt\b|\blrt\b|train|kereta|\bhdb\b|\bcoe\b|hawker|haze|\bpsi\b|holiday|libur|carpark|parkir|taxi|dengue|school|sekolah|module|modul|\bnus\b|\bntu\b|uv\b|flood|banjir|traffic|macet/i,
  sats4ai: /\bcall\b|telepon|telfon|nelpon|phone|image|gambar|video|voice|suara|\btts\b|speech|translat|terjemah|\bfax\b|\bsms\b|lightning|\bsats?\b|music|lagu|ocr|pdf|upscale|background/i,
  covesms: /\bsms\b|\botp\b|verification|verifikasi|virtual number|nomor|number|sign ?up|daftar/i,
};

/**
 * Whether a server's tools should be loaded up front for this question (true), or left deferred
 * behind tool search (false). Unknown servers are matched by their name only.
 */
export function serverRelevant(name: string, query: string): boolean {
  if (new RegExp(`\\b${name.replace(/[^a-z0-9]/gi, '.')}\\b`, 'i').test(query)) return true;
  const topic = SERVER_TOPICS[name];
  return topic ? topic.test(query) : false;
}
