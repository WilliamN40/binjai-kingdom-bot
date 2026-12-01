/**
 * Quiet hours: a daily window (group's local time) in which the secretary starts no new
 * answers for people's questions. Only new questions are held back: scheduled tasks and
 * scripts, background jobs, hooks, commands and answers already running all carry on.
 */

export interface QuietWindow {
  /** Minutes after local midnight. */
  start: number;
  end: number;
}

const HHMM = /^([01]?\d|2[0-3])[:.]?([0-5]\d)$/;

function minutesOf(value: string): number | undefined {
  const m = HHMM.exec(value.trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : undefined;
}

/** "03:30-06:00" (also "3:30–6:00", "0330-0600") → window; undefined if it isn't one. */
export function parseQuietHours(spec: string | undefined): QuietWindow | undefined {
  if (!spec) return undefined;
  const parts = spec.split(/\s*(?:-|–|—|to)\s*/i);
  if (parts.length !== 2) return undefined;
  const start = minutesOf(parts[0]);
  const end = minutesOf(parts[1]);
  if (start === undefined || end === undefined || start === end) return undefined;
  return { start, end };
}

const pad = (n: number) => String(n).padStart(2, '0');
const label = (mins: number) => `${pad(Math.floor(mins / 60))}:${pad(mins % 60)}`;

/** Canonical "HH:MM-HH:MM". */
export function formatQuietHours(window: QuietWindow): string {
  return `${label(window.start)}-${label(window.end)}`;
}

/** Local date (YYYY-MM-DD) and minutes after midnight of `now` in `timeZone`. */
function localParts(now: Date, timeZone: string): { day: string; minutes: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '00';
  return { day: `${get('year')}-${get('month')}-${get('day')}`, minutes: Number(get('hour')) * 60 + Number(get('minute')) };
}

/**
 * Is `now` inside the window? Returns a key naming this night's window (so a reply can be sent
 * once per person per window), or undefined when outside. Windows may cross midnight.
 */
export function quietNow(window: QuietWindow | undefined, now: Date, timeZone: string): string | undefined {
  if (!window) return undefined;
  const { day, minutes } = localParts(now, timeZone);
  if (window.start < window.end) {
    return minutes >= window.start && minutes < window.end ? `${day} ${formatQuietHours(window)}` : undefined;
  }
  // Crosses midnight, e.g. 23:00-06:00: the part after midnight belongs to the window that began the day before.
  if (minutes >= window.start) return `${day} ${formatQuietHours(window)}`;
  if (minutes < window.end) {
    const before = localParts(new Date(now.getTime() - (minutes + 1) * 60_000), timeZone).day;
    return `${before} ${formatQuietHours(window)}`;
  }
  return undefined;
}

/** The reply a person gets for their first question in a window. */
export function quietReply(window: QuietWindow): string {
  return `😴 Sekre is resting (quiet hours ${label(window.start)}–${label(window.end)}). Ask again after ${label(window.end)}. Scheduled tasks and running jobs carry on.`;
}
