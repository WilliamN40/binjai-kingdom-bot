/**
 * Silent hours: a daily window (group's local time) in which everything the bot posts in that
 * group goes out with disable_notification, so members get no sound or vibration. Nothing is
 * paused: answers, tasks, scripts, jobs and hooks run as usual.
 */

export interface SilentWindow {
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
export function parseSilentHours(spec: string | undefined): SilentWindow | undefined {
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
export function formatSilentHours(window: SilentWindow): string {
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
export function silentNow(window: SilentWindow | undefined, now: Date, timeZone: string): string | undefined {
  if (!window) return undefined;
  const { day, minutes } = localParts(now, timeZone);
  if (window.start < window.end) {
    return minutes >= window.start && minutes < window.end ? `${day} ${formatSilentHours(window)}` : undefined;
  }
  // Crosses midnight, e.g. 23:00-06:00: the part after midnight belongs to the window that began the day before.
  if (minutes >= window.start) return `${day} ${formatSilentHours(window)}`;
  if (minutes < window.end) {
    const before = localParts(new Date(now.getTime() - (minutes + 1) * 60_000), timeZone).day;
    return `${before} ${formatSilentHours(window)}`;
  }
  return undefined;
}

/** Bot API methods that post a message and accept disable_notification. */
export const SILENCEABLE_METHODS = new Set([
  'sendMessage', 'sendPhoto', 'sendVideo', 'sendAnimation', 'sendAudio', 'sendDocument', 'sendVoice',
  'sendVideoNote', 'sendSticker', 'sendMediaGroup', 'sendPoll', 'sendDice', 'sendLocation', 'sendVenue',
  'sendContact', 'sendPaidMedia', 'sendInvoice', 'sendGame', 'copyMessage', 'copyMessages',
  'forwardMessage', 'forwardMessages', 'pinChatMessage',
]);

/**
 * Should this API call go out silently? Only for posting methods, only when the payload did not
 * choose for itself, and only when the target chat is inside its silent window right now.
 */
export function shouldSilence(
  method: string,
  payload: Record<string, unknown> | undefined,
  windowOf: (chatId: number) => string | undefined,
  now: Date,
  timeZone: string,
): boolean {
  if (!SILENCEABLE_METHODS.has(method) || !payload) return false;
  if (payload.disable_notification !== undefined) return false;
  const chatId = Number(payload.chat_id);
  if (!Number.isFinite(chatId)) return false;
  return silentNow(parseSilentHours(windowOf(chatId)), now, timeZone) !== undefined;
}
