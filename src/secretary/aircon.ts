/**
 * NTU hall aircon: each person controls their own unit, and nobody else's.
 *
 * Talks to the same HTTPS API as the official hall aircon app, the way the unofficial
 * hall-aircon CLI does (https://github.com/dalzyu/hall-aircon-cli, MIT): GET me for the state,
 * POST v2/ac/control for changes. What the service accepts (modes, fan speeds, the setpoint range)
 * was read from its own validation messages and config and tested on a real unit (AIRCON_FACTS).
 *
 * Whose aircon it is comes from one place only: the Telegram user id of the person acting. Their
 * session token is a personal account (personal.ts), so it never reaches a group's machine, a
 * prompt or the record. This file knows nothing about Telegram; aircon-chat.ts is the glue.
 *
 * The rule for everything here: the owner of an aircon may do anything with it, and set up anything
 * to act on it for them (timers, repeating timers, a scheduled task they allowed). Nobody else can.
 */

import * as fs from 'fs';
import * as path from 'path';
import { createHash, randomBytes } from 'crypto';
import { config } from '../config.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { personalAccount, removePersonalAccount, setPersonalAccount } from './personal.js';

const BASE_URL = 'https://apintu-prod.daikinpayu.com';
/** Where NTU's sign-in sends the browser afterwards; what follows the prefix is the one-time login code. */
export const SAML_PREFIX = 'https://cmsntu-prod.daikinpayu.com/adfs/saml/redirect/';
/** The official app's User-Agent; the API turns other clients away. */
const USER_AGENT = 'Dart/3.0 (dart:io)';
const SERVICE = 'aircon';

export const FAN_LEVELS = ['A', 'L', 'LM', 'M', 'MH', 'H'] as const;
export type FanLevel = (typeof FAN_LEVELS)[number];
const FAN_NAMES: Record<FanLevel, string> = { A: 'Auto', L: 'Low', LM: 'Low-Medium', M: 'Medium', MH: 'Medium-High', H: 'High' };

/** The modes the service accepts (its own list, from its validation message, 4 Dec 2026). There is no heat. */
export const MODES = ['cool', 'fan', 'auto', 'dry'] as const;
export type AirconMode = (typeof MODES)[number];
const MODE_CODES: Record<AirconMode, string> = { cool: 'C', fan: 'F', auto: 'A', dry: 'D' };
const MODE_NAMES: Record<string, string> = { C: 'Cool', F: 'Fan only', A: 'Auto', D: 'Dry', H: 'Heat' };
export const modeName = (code: string | null): string => (code === null ? 'not reported' : (MODE_NAMES[code] ?? code));

/**
 * Lowest setpoint the hall's system applies when it comes from the app or this bot (its config
 * says temperature_allowed_min 22, and 18 or 16 sent through it were accepted but never applied;
 * tested 4 Dec 2026). The remote in the room is not held to it.
 */
export const MIN_TEMPERATURE = 22;
export const MAX_TEMPERATURE = 30;

/**
 * What is known about these units and this service, tested on a real unit (4 Dec 2026). The
 * assistant's aircon tools carry it, so questions about the aircon get right answers.
 */
export const AIRCON_FACTS =
  'Facts about the NTU hall aircon (tested on a real unit): ' +
  'Modes: cool, fan (fan only), auto and dry (dehumidify); there is no heat. ' +
  'Each mode keeps its own setpoint, fan and swing: switching mode can change those too, and switching back brings them back (on the tested unit, dry mode came back at 20°C, fan auto, swing off, so a setpoint below 22 right after a mode change is that mode\'s own, not the remote). ' +
  'Fan: auto plus five speeds (low, low-medium, medium, medium-high, high). Swing: on or off. ' +
  `Setpoint through the app or this bot: ${MIN_TEMPERATURE} to ${MAX_TEMPERATURE}°C (the official app shows 22 to 26). The hall's system does not apply anything lower that comes from the app or the bot; the remote in the room can go lower, and the bot then shows what the remote set. ` +
  'Powerful, econo, quiet and the other special modes are only on the room remote: the service has no command for them and does not show whether they are on. ' +
  'A change shows on the unit after a few seconds (a mode change about 10 s). ' +
  'Price: $0.39 an hour ($0.0065 a minute) from the wallet; turning it off ends the billed session. It switches off by itself at 11am every day, and when the wallet runs out. ' +
  `Top-ups: $10, $20, $30, $40 or $50 by PayNow QR (expires after 15 minutes) or card; the wallet holds at most $50; the app warns below $3. ` +
  'Using the room remote is charged to the Room Account holder (by default the first resident to move in); using the app or this bot is charged to whoever switched it on. ' +
  "An account controls the unit it is paired with, by the code on the room's QR code (e.g. NYC-22-07-26-01); scan the QR in a new room to pair it after moving. " +
  'Unused credit is refunded after checking out of the hall. Faults: the NTU ServiceNow portal, och-housing@ntu.edu.sg, urgent 6790 4777.';

/** Words for what only the remote can do, and the answer to them. */
const REMOTE_ONLY = /^(powerful|turbo|boost|jet|econo|eco|economy|quiet|silent|sleep|comfort|streamer|heat|heating)$/;
const REMOTE_ONLY_ANSWER =
  'Only the remote in your room can do that: the hall\'s system has no command for powerful, econo, quiet or heat, and does not show them. ' +
  'From here: power, mode (cool, fan, auto, dry), temperature, fan speed and swing.';
const belowFloor = (temperature: number) =>
  `${temperature}°C is below what the hall's system takes from the app or from me (${MIN_TEMPERATURE} to ${MAX_TEMPERATURE}°C). The remote in your room can go lower.`;

/**
 * Waits that tests shorten. A change takes a few seconds to show (a mode change about 10 s), and
 * one sent before the previous has shown can be lost, so each step waits for the unit to show it.
 */
export const timing = { pollMs: 3000, confirmMs: 25_000, requestMs: 20_000, cardWaitMs: 90_000 };

export class AirconError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message || `HTTP ${status}`);
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function request(method: 'GET' | 'POST', route: string, token?: string, body?: Record<string, unknown>): Promise<{ meta: Record<string, unknown>; data: unknown }> {
  let response: Response;
  let raw: string;
  try {
    response = await fetch(`${BASE_URL}/${route}`, {
      method,
      headers: {
        'User-Agent': USER_AGENT,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timing.requestMs),
      redirect: 'error',
    });
    raw = await response.text();
  } catch (error) {
    throw new AirconError(0, `could not reach the aircon service (${(error as Error).name})`);
  }
  let parsed: unknown;
  try {
    parsed = raw.trim() ? JSON.parse(raw) : {};
  } catch {
    parsed = undefined;
  }
  const envelope = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  const meta = envelope?.meta && typeof envelope.meta === 'object' ? (envelope.meta as Record<string, unknown>) : {};
  // A validation error names what was wrong ("Only accept string, [C: Cool, ...]").
  const issues = Array.isArray(meta.issues) ? (meta.issues as Array<Record<string, unknown>>).map((i) => text(i.msg)).filter(Boolean).join('; ') : '';
  const said = [typeof meta.message === 'string' ? meta.message : '', issues].filter(Boolean).join(': ').slice(0, 300);
  if (!response.ok) throw new AirconError(response.status, said || `the aircon service answered HTTP ${response.status}`);
  if (!envelope) throw new AirconError(0, 'the aircon service sent something unreadable');
  const status = typeof meta.status === 'number' ? meta.status : 200;
  if (status !== 200) throw new AirconError(status, said || 'the aircon service refused the request');
  return { meta, data: envelope.data };
}

// ── Who has linked an aircon ─────────────────────────────────────────

export function hasAircon(userId: number | undefined): boolean {
  return personalAccount(userId, SERVICE) !== undefined;
}

class NotLinked extends Error {}

function tokenOf(userId: number): string {
  const account = personalAccount(userId, SERVICE);
  if (!account) throw new NotLinked();
  return account.token;
}

export const HOW_TO_LINK =
  'Your hall aircon is not linked yet. Send me this in a private chat (not in the group): /aircon login <your NTU email>';

/** The service answers 401 for a session it no longer accepts (and 402 when none was sent). */
const isAuthFailure = (error: unknown): boolean => error instanceof AirconError && [401, 402, 403].includes(error.status);

/** An error as the person should read it. Never contains a token. */
export function explain(error: unknown): string {
  if (error instanceof NotLinked) return HOW_TO_LINK;
  if (error instanceof AirconError) {
    if (isAuthFailure(error)) {
      return 'Your aircon login is no longer accepted (it expired or was logged out). Link it again in a private chat with me: /aircon login <your NTU email>';
    }
    return `Not done: ${error.message}.`;
  }
  return `Not done: ${(error as Error).message}`;
}

// ── State ────────────────────────────────────────────────────────────

export interface AirconStatus {
  balance: string | null;
  /** False when the account has no unit attached. */
  hasUnit: boolean;
  room: string;
  /** The aircon's code, as printed with the room's QR (e.g. NYC-22-07-26-01). */
  code: string;
  hall: string;
  power: boolean;
  /** The service's code: C cool, F fan, A auto, D dry. */
  mode: string | null;
  setpoint: number | null;
  roomTemperature: number | null;
  /** Null when the unit does not report a fan speed (then it cannot be set either). */
  fan: string | null;
  /** Null when the unit does not report a swing position. */
  swing: 'on' | 'off' | null;
  online: boolean;
  maintenance: boolean;
}

const text = (value: unknown): string => (typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '');
const numberOrNull = (value: unknown): number | null => {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
};

function toStatus(data: unknown): AirconStatus {
  const d = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;
  const a = (d.aircon && typeof d.aircon === 'object' ? d.aircon : undefined) as Record<string, unknown> | undefined;
  const hall = (a?.hall && typeof a.hall === 'object' ? a.hall : {}) as Record<string, unknown>;
  const room = (a?.room && typeof a.room === 'object' ? a.room : {}) as Record<string, unknown>;
  const flap = a?.flap;
  return {
    balance: d.balance === undefined || d.balance === null ? null : text(d.balance),
    hasUnit: Boolean(a),
    room: text(a?.room_name) || text(room.room_name) || text(a?.aircon_code),
    code: text(a?.aircon_code),
    hall: text(hall.hall_name),
    power: a?.power === true || a?.power === 1 || a?.power === '1',
    mode: a?.mode === undefined || a?.mode === null ? null : text(a.mode),
    setpoint: numberOrNull(a?.setpoint),
    roomTemperature: numberOrNull(a?.current_temperature),
    fan: a?.fanstep === undefined || a?.fanstep === null || a?.fanstep === '' ? null : text(a.fanstep),
    swing: flap === 'S' ? 'on' : flap === 'N' ? 'off' : null,
    online: Boolean(a?.comm_stat),
    maintenance: Boolean(a?.maintenance_mode),
  };
}

async function fetchStatus(token: string): Promise<AirconStatus> {
  return toStatus((await request('GET', 'me', token)).data);
}

export async function readStatus(userId: number): Promise<AirconStatus> {
  return fetchStatus(tokenOf(userId));
}

const fanName = (fan: string | null): string => (fan === null ? 'not reported' : (FAN_NAMES[fan as FanLevel] ?? fan));

export function statusLines(s: AirconStatus): string {
  if (!s.hasUnit) return `• No aircon unit is attached to this account.\n• Balance: SGD ${s.balance ?? '?'}`;
  const lines = [
    `• Power: ${s.power ? 'ON' : 'OFF'}`,
    ...(s.mode ? [`• Mode: ${modeName(s.mode)}`] : []),
    `• Setpoint: ${s.setpoint === null ? '?' : `${s.setpoint}°C`}`,
    `• Room temperature: ${s.roomTemperature === null ? '?' : `${s.roomTemperature}°C`}`,
    `• Fan: ${fanName(s.fan)}`,
    `• Swing: ${s.swing ?? 'not reported'}`,
  ];
  if (!s.online) lines.push('• The unit is OFFLINE (not reachable right now)');
  if (s.maintenance) lines.push('• The unit is in maintenance mode');
  lines.push(`• Balance: SGD ${s.balance ?? '?'}`);
  return lines.join('\n');
}

export function statusText(s: AirconStatus): string {
  const where = [s.room, s.hall].filter(Boolean).join(', ');
  return `❄️ Aircon${where ? ` (${where})` : ''}\n${statusLines(s)}`;
}

// ── Changes ──────────────────────────────────────────────────────────

export interface AirconChanges {
  power?: 'on' | 'off';
  mode?: AirconMode;
  /** Whole degrees Celsius, MIN_TEMPERATURE to MAX_TEMPERATURE. */
  temperature?: number;
  fan?: FanLevel;
  swing?: 'on' | 'off';
}

/** Why these changes cannot be asked for at all, or undefined. */
export function changesProblem(changes: AirconChanges): string | undefined {
  if (changes.power === undefined && changes.mode === undefined && changes.temperature === undefined && changes.fan === undefined && changes.swing === undefined) {
    return 'Nothing to change was given.';
  }
  if (changes.power !== undefined && changes.power !== 'on' && changes.power !== 'off') return 'Power is on or off.';
  if (changes.mode !== undefined && !MODES.includes(changes.mode)) return `The mode is one of ${MODES.join(', ')} (there is no heat).`;
  if (changes.temperature !== undefined) {
    if (!Number.isInteger(changes.temperature)) return 'The temperature is a whole number of degrees.';
    if (changes.temperature < MIN_TEMPERATURE) return belowFloor(changes.temperature);
    if (changes.temperature > MAX_TEMPERATURE) return `The highest setpoint is ${MAX_TEMPERATURE}°C.`;
  }
  if (changes.fan !== undefined && !FAN_LEVELS.includes(changes.fan)) return `The fan speed is one of ${FAN_LEVELS.join(', ')}.`;
  if (changes.swing !== undefined && changes.swing !== 'on' && changes.swing !== 'off') return 'Swing is on or off.';
  return undefined;
}

export function describeChanges(changes: AirconChanges): string {
  const parts: string[] = [];
  if (changes.power === 'on') parts.push('turn ON');
  if (changes.mode !== undefined) parts.push(`${modeName(MODE_CODES[changes.mode])} mode`);
  if (changes.temperature !== undefined) parts.push(`set ${changes.temperature}°C`);
  if (changes.fan !== undefined) parts.push(`fan ${FAN_NAMES[changes.fan]}`);
  if (changes.swing !== undefined) parts.push(`swing ${changes.swing}`);
  if (changes.power === 'off') parts.push('turn OFF');
  return parts.join(', ');
}

/**
 * Limits on what one person's unit is sent, whoever or whatever asked: a compressor must not be
 * switched on and off over and over, and the service asks clients not to flood it.
 */
const POWER_SWITCHES = { max: 4, windowMs: 15 * 60_000 };
const COMMANDS = { max: 15, windowMs: 10 * 60_000 };
const powerTimes = new Map<number, number[]>();
const commandTimes = new Map<number, number[]>();

function recent(times: Map<number, number[]>, userId: number, windowMs: number, now: number): number[] {
  const kept = (times.get(userId) ?? []).filter((t) => now - t < windowMs);
  times.set(userId, kept);
  return kept;
}

export interface ChangeResult {
  /** What was sent and accepted by the service, in words. */
  sent: string[];
  /** What already was as asked, so nothing was sent for it. */
  already: string[];
  /** What the unit does not show yet after the wait (the service accepted it all the same). */
  unconfirmed: string[];
  status: AirconStatus;
}

/** Reads the unit until it shows what was sent (or the wait is over); undefined if it could not be read at all. */
async function waitUntil(token: string, shown: (s: AirconStatus) => boolean): Promise<AirconStatus | undefined> {
  const deadline = Date.now() + timing.confirmMs;
  let last: AirconStatus | undefined;
  do {
    await sleep(timing.pollMs);
    last = (await fetchStatus(token).catch(() => undefined)) ?? last;
    if (last && shown(last)) return last;
  } while (Date.now() < deadline);
  return last;
}

/**
 * Carries out changes on the person's own unit: looks first (online, not in maintenance, the
 * unit supports it), sends only what differs, and reads it back. Power on goes first and power
 * off last; a mode change goes alone before the rest, because each mode brings back its own
 * setpoint, fan and swing; setpoint, fan and swing then go together. Each step waits until the
 * unit shows it, since a command sent too soon after another can be lost. `via` is for the log.
 */
export async function applyChanges(userId: number, changes: AirconChanges, via: string, now = Date.now()): Promise<ChangeResult> {
  const problem = changesProblem(changes);
  if (problem) throw new Error(problem);
  const token = tokenOf(userId);
  const before = await fetchStatus(token);
  if (!before.hasUnit) throw new Error('no aircon unit is attached to your account');
  if (before.maintenance) throw new Error('the unit is in maintenance mode, so it takes no commands right now');
  if (!before.online) throw new Error('the unit is offline (the service cannot reach it), so nothing was sent');
  if (changes.fan !== undefined && before.fan === null) throw new Error('your unit does not report a fan speed, so it cannot be set from here');
  if (changes.swing !== undefined && before.swing === null) throw new Error('your unit does not report a swing position, so it cannot be set from here');

  const modeCode = changes.mode === undefined ? undefined : MODE_CODES[changes.mode];
  const shows = {
    power: (s: AirconStatus) => changes.power === undefined || s.power === (changes.power === 'on'),
    mode: (s: AirconStatus) => modeCode === undefined || s.mode === modeCode,
    temperature: (s: AirconStatus) => changes.temperature === undefined || s.setpoint === changes.temperature,
    fan: (s: AirconStatus) => changes.fan === undefined || s.fan === changes.fan,
    swing: (s: AirconStatus) => changes.swing === undefined || s.swing === changes.swing,
  };
  const settingsShown = (s: AirconStatus) => shows.temperature(s) && shows.fan(s) && shows.swing(s);

  // At most this many commands (fewer if some are already as asked).
  const planned =
    (changes.power === 'on' && !before.power ? 1 : 0) +
    (modeCode !== undefined && before.mode !== modeCode ? 1 : 0) +
    (!settingsShown(before) || modeCode !== undefined ? 1 : 0) +
    (changes.power === 'off' && before.power ? 1 : 0);
  const switching = (changes.power === 'on' && !before.power) || (changes.power === 'off' && before.power);
  const switches = recent(powerTimes, userId, POWER_SWITCHES.windowMs, now);
  if (switching && switches.length >= POWER_SWITCHES.max) {
    const minutes = Math.ceil((POWER_SWITCHES.windowMs - (now - switches[0])) / 60_000);
    throw new Error(`the aircon was switched on or off ${POWER_SWITCHES.max} times in the last 15 minutes; to spare the compressor, try again in ${minutes} min`);
  }
  const commands = recent(commandTimes, userId, COMMANDS.windowMs, now);
  if (commands.length + planned > COMMANDS.max) throw new Error('too many aircon commands in the last 10 minutes; try again a little later');

  const sent: string[] = [];
  const already: string[] = [];
  let current = before;
  let unreadable = false;
  let trying = '';
  const step = async (body: Record<string, string>, labels: string[], power: boolean, shown: (s: AirconStatus) => boolean) => {
    trying = labels.join(', ');
    await request('POST', 'v2/ac/control', token, body);
    commands.push(now);
    if (power) switches.push(now);
    sent.push(...labels);
    const seen = await waitUntil(token, shown);
    unreadable = !seen;
    if (seen) current = seen;
  };

  try {
    if (changes.power === 'on') {
      if (current.power) already.push('power ON');
      else await step({ power: '1' }, ['power ON'], true, shows.power);
    }
    if (modeCode !== undefined) {
      const label = `${modeName(modeCode)} mode`;
      if (current.mode === modeCode) already.push(label);
      else await step({ mode: modeCode }, [label], false, shows.mode);
    }
    // Against the state after the mode change: the new mode may already have what was asked.
    const body: Record<string, string> = {};
    const labels: string[] = [];
    const consider = (same: boolean, label: string, key: string, value: string) => {
      if (same) already.push(label);
      else {
        body[key] = value;
        labels.push(label);
      }
    };
    if (changes.temperature !== undefined) consider(current.setpoint === changes.temperature, `setpoint ${changes.temperature}°C`, 'setpoint', String(changes.temperature));
    if (changes.fan !== undefined) consider(current.fan === changes.fan, `fan ${FAN_NAMES[changes.fan]}`, 'fanstep', changes.fan);
    if (changes.swing !== undefined) consider(current.swing === changes.swing, `swing ${changes.swing}`, 'flap', changes.swing === 'on' ? 'S' : 'N');
    if (labels.length) await step(body, labels, false, settingsShown);
    if (changes.power === 'off') {
      if (!current.power) already.push('power OFF');
      else await step({ power: '0' }, ['power OFF'], true, shows.power);
    }
  } catch (error) {
    console.warn(`[Aircon] user ${userId} via ${via}: ${describeChanges(changes)} stopped after [${sent.join(', ')}]: ${(error as Error).message}`);
    const reason = isAuthFailure(error) ? explain(error) : `the service refused "${trying}" (${(error as Error).message})`;
    throw new Error(sent.length ? `${reason}. Already accepted before that: ${sent.join(', ')}.` : reason);
  }
  if (!sent.length) return { sent, already, unconfirmed: [], status: before };

  const unconfirmed: string[] = [];
  if (unreadable && current === before) {
    unconfirmed.push('the state could not be read back');
  } else {
    if (!shows.power(current)) unconfirmed.push(`power still shows ${current.power ? 'ON' : 'OFF'}`);
    if (!shows.mode(current)) unconfirmed.push(`mode still shows ${modeName(current.mode)}`);
    if (!shows.temperature(current)) unconfirmed.push(`setpoint still shows ${current.setpoint ?? '?'}°C`);
    if (!shows.fan(current)) unconfirmed.push(`fan still shows ${fanName(current.fan)}`);
    if (!shows.swing(current)) unconfirmed.push(`swing still shows ${current.swing ?? '?'}`);
  }
  console.log(`[Aircon] user ${userId} via ${via}: ${sent.join(', ')}${unconfirmed.length ? ` (not confirmed: ${unconfirmed.join('; ')})` : ' (confirmed)'}`);
  return { sent, already, unconfirmed, status: current };
}

/** What happened, for the person: never "done" on the strength of the command alone. */
export function resultText(result: ChangeResult): string {
  const head: string[] = [];
  if (result.sent.length) {
    head.push(
      result.unconfirmed.length
        ? `⚠️ The service accepted: ${result.sent.join(', ')}. But the unit does not show it yet (${result.unconfirmed.join('; ')}). It can take a few more seconds: check with /aircon status, or in the official app.`
        : `✅ Aircon: ${result.sent.join(', ')}.`,
    );
  }
  if (result.already.length) head.push(`Already as asked: ${result.already.join(', ')}${result.sent.length ? '' : ' (nothing was sent)'}.`);
  return `${head.join('\n')}\n${statusLines(result.status)}`;
}

// ── History ──────────────────────────────────────────────────────────

type Column = [label: string, key: string];
const HISTORY: Record<'usage' | 'topups' | 'inbox', { route: (limit: number, offset: number) => string; columns: Column[]; title: string }> = {
  usage: {
    route: (limit, offset) => `usage/history?limit=${limit}&offset=${offset}`,
    columns: [['start', 'starttime'], ['end', 'endtime'], ['minutes', 'duration'], ['cost', 'amount'], ['rate/min', 'rate'], ['aircon', 'aircon_name']],
    title: 'Usage sessions',
  },
  topups: {
    route: (limit) => `topup/history?limit=${limit}`,
    columns: [['date', 'created_on'], ['type', 'type'], ['amount', 'amount'], ['status', 'status'], ['ref', 'txn_id']],
    title: 'Top-ups',
  },
  inbox: {
    route: (limit) => `notification?limit=${limit}`,
    columns: [['sent', 'send_on'], ['title', 'title'], ['message', 'message']],
    title: 'Notifications',
  },
};
export type HistoryKind = keyof typeof HISTORY;

export async function historyText(userId: number, kind: HistoryKind, limit = 10, offset = 0): Promise<string> {
  const spec = HISTORY[kind];
  const count = Math.min(30, Math.max(1, Math.trunc(limit) || 10));
  const { meta, data } = await request('GET', spec.route(count, Math.max(0, Math.trunc(offset) || 0)), tokenOf(userId));
  const rows = Array.isArray(data) ? (data as Array<Record<string, unknown>>) : [];
  if (!rows.length) return `${spec.title}: no records.`;
  const total = typeof meta.rowCount === 'number' ? ` (${meta.rowCount} in all)` : '';
  const lines = rows.map((row) =>
    `• ${spec.columns.map(([label, key]) => [label, text(row[key]).replace(/\s+/g, ' ').slice(0, 300)]).filter(([, value]) => value).map(([label, value]) => `${label} ${value}`).join(', ')}`,
  );
  return `${spec.title}${total}, newest first:\n${lines.join('\n')}`;
}

// ── Wallet, pairing and the service's own information ────────────────

/** Top-ups the service takes (its validation: "Allowed input: 10,20,30,40,50"); the wallet holds at most $50. */
export const TOPUP_AMOUNTS = [10, 20, 30, 40, 50] as const;
export const WALLET_CAP = 50;
export type TopUpMethod = 'paynow' | 'card';
export type TopUp = { kind: 'paynow'; png: Buffer; amount: number } | { kind: 'card'; url: string; amount: number };

/** How much more the wallet can take now, in whole tens (0 when it is full). */
export function topUpRoom(balance: string | null): number {
  const held = Number(balance ?? 0);
  return Number.isFinite(held) ? Math.max(0, Math.floor((WALLET_CAP - held) / 10) * 10) : WALLET_CAP;
}

/**
 * Asks the service for a top-up of the person's own wallet: a PayNow QR (it expires after 15
 * minutes) or a card payment page (NETS). Nothing is paid until the person pays it themselves.
 */
export async function createTopUp(userId: number, amount: number, method: TopUpMethod): Promise<TopUp> {
  if (!TOPUP_AMOUNTS.includes(amount as (typeof TOPUP_AMOUNTS)[number])) throw new Error('A top-up is $10, $20, $30, $40 or $50.');
  const token = tokenOf(userId);
  const status = await fetchStatus(token);
  const room = topUpRoom(status.balance);
  if (amount > room) {
    throw new Error(
      room
        ? `the wallet holds at most $${WALLET_CAP} and has $${status.balance}, so the most you can top up now is $${room}`
        : `the wallet holds at most $${WALLET_CAP} and has $${status.balance}, so it cannot take a top-up now`,
    );
  }
  const { data } = await request('POST', 'topup', token, { amount: String(amount), type: method === 'paynow' ? 'PayNow' : 'VisaMaster' });
  const d = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;
  if (method === 'paynow') {
    const m = typeof d.qrcode === 'string' ? d.qrcode.match(/^data:image\/png;base64,([A-Za-z0-9+/=]+)$/) : null;
    const png = m ? Buffer.from(m[1], 'base64') : undefined;
    if (!png || png.length < 64 || png.length > 2_000_000 || png.subarray(1, 4).toString('latin1') !== 'PNG') {
      throw new Error('the service did not send a PayNow QR code');
    }
    console.log(`[Aircon] user ${userId} asked for a $${amount} PayNow top-up`);
    return { kind: 'paynow', png, amount };
  }
  const url = typeof d.payment_url === 'string' ? d.payment_url : '';
  if (!url.startsWith(`${BASE_URL}/payment/`) || /\s/.test(url)) throw new Error('the service did not send a card payment page');
  console.log(`[Aircon] user ${userId} asked for a $${amount} card top-up`);
  return { kind: 'card', url, amount };
}

export const topUpCaption = (amount: number, who: string) =>
  `💳 PayNow QR: $${amount} into ${who}'s aircon wallet. Scan it in your bank app within 15 minutes; the balance shows it once paid (/aircon).`;

/** An aircon's code as printed on the QR code in the room, e.g. NYC-22-07-26-01. */
export const AIRCON_CODE = /^[A-Za-z0-9][A-Za-z0-9-]{2,39}$/;
export type AccountAction = 'pair' | 'room_account';

/** The room part of an aircon code (NYC-22-07-26-01 is in room NYC-22-07-26). */
const roomOf = (code: string) => code.toUpperCase().replace(/-\d{1,2}$/, '');

/**
 * What pairing with a code, or becoming its Room Account holder, means for this person, said
 * before it is done. Pairing a room that is not theirs lets them switch that room's aircon.
 */
export async function describeAccountAction(userId: number, action: AccountAction, code: string): Promise<string> {
  if (!AIRCON_CODE.test(code)) throw new Error('That is not an aircon code. It looks like NYC-22-07-26-01 and is printed with the QR code in the room.');
  const status = await fetchStatus(tokenOf(userId)).catch(() => undefined);
  const current = status?.hasUnit ? status.code || status.room || '' : '';
  const otherRoom = Boolean(status?.code) && roomOf(code) !== roomOf(status!.code);
  if (action === 'pair') {
    return (
      `Pair your account with aircon ${code.toUpperCase()}: from then on you control that unit from here and from the app, and what you switch on is paid from your wallet.` +
      (current ? ` Now paired: ${current}.` : '') +
      (otherRoom ? `\n⚠️ That is not your current room. Pair another room only when you move there, or with its resident's OK: you would be able to switch their aircon.` : '')
    );
  }
  return (
    `Become the Room Account holder of aircon ${code.toUpperCase()}: whenever anyone uses that room's remote control, your wallet pays. ` +
    "A room always has a holder: it can only be handed on, when another resident does this." +
    (otherRoom ? `\n⚠️ That is not your current room (${current}).` : '')
  );
}

/** Pairs the person's account with an aircon, or makes them its Room Account holder; returns the state after. */
export async function accountAction(userId: number, action: AccountAction, code: string): Promise<AirconStatus> {
  if (!AIRCON_CODE.test(code)) throw new Error('That is not an aircon code. It looks like NYC-22-07-26-01 and is printed with the QR code in the room.');
  const token = tokenOf(userId);
  await request('POST', action === 'pair' ? 'ac/pair' : 'ac/default', token, { code: code.toUpperCase() });
  console.log(`[Aircon] user ${userId} ${action === 'pair' ? 'paired with' : 'became the Room Account holder of'} ${code.toUpperCase()}`);
  return fetchStatus(token);
}

/** The service's own answers (its FAQ), as text. */
export async function faqText(userId: number): Promise<string> {
  const { data } = await request('GET', 'faq', tokenOf(userId));
  const items = Array.isArray(data) ? (data as Array<Record<string, unknown>>) : [];
  if (!items.length) return 'The aircon service has no FAQ right now.';
  return `Hall aircon FAQ (from the service):\n\n${items.map((i) => `${text(i.question).replace(/\s+/g, ' ').trim()}\n${text(i.answer).replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim()}`).join('\n\n')}`;
}

/** Prices, limits, payment methods, the manual and the help desk, read from the service's config. */
export async function serviceInfoText(userId: number): Promise<string> {
  const token = tokenOf(userId);
  const names = ['payment_dominations', 'payment_types', 'wallet_balance_min', 'temperature_allowed_min', 'temperature_allowed_max', 'walkthrough_url', 'service_url', 'app_version'] as const;
  const values = await Promise.all(
    names.map((name) =>
      request('GET', `app-config/${name}`, token).then(
        ({ data }) => (data && typeof data === 'object' ? (data as Record<string, unknown>).value : undefined),
        () => undefined,
      ),
    ),
  );
  const v = Object.fromEntries(names.map((name, i) => [name, values[i]])) as Record<(typeof names)[number], unknown>;
  const list = (value: unknown, key: string) =>
    Array.isArray(value) ? (value as Array<Record<string, unknown>>).filter((x) => x.enable !== false).map((x) => text(x[key])).filter(Boolean) : [];
  const amounts = list(v.payment_dominations, 'amount');
  const types = list(v.payment_types, 'type_name').map((t) => (t === 'VisaMaster' ? 'Visa/Mastercard' : t));
  const lines = [
    'Hall aircon, from the service:',
    `• Price: $0.39 an hour ($0.0065 a minute), from your wallet`,
    `• Top-up: ${amounts.length ? amounts.map((a) => `$${a}`).join(', ') : '$10 to $50 in tens'}${types.length ? ` by ${types.join(' or ')}` : ''}; the wallet holds at most $${WALLET_CAP} (/aircon topup 20, /aircon topup 20 card)`,
    `• Temperature in the app: ${text(v.temperature_allowed_min) || MIN_TEMPERATURE} to ${text(v.temperature_allowed_max) || '26'}°C (from here ${MIN_TEMPERATURE} to ${MAX_TEMPERATURE}; the remote goes lower)`,
    ...(text(v.wallet_balance_min) ? [`• Lowest balance it runs on: $${text(v.wallet_balance_min)} (it switches off when the credit runs out)`] : []),
    '• It switches off by itself at 11am every day',
    ...(text(v.walkthrough_url) ? [`• Manual: ${text(v.walkthrough_url)}`] : []),
    ...(text(v.service_url) ? [`• Faults and questions: ${text(v.service_url)}, och-housing@ntu.edu.sg, urgent: 6790 4777`] : []),
    ...(text(v.app_version) ? [`• Service app version: ${text(v.app_version)}`] : []),
  ];
  return lines.join('\n');
}

const resetTimes = new Map<number, number[]>();

/** Asks the service to email a password reset (for accounts that sign in with a password, not NTU sign-on). */
export async function requestPasswordReset(userId: number, email: string, now = Date.now()): Promise<void> {
  if (!/^[^\s@]{1,64}@[^\s@]{3,190}$/.test(email)) throw new Error('That does not look like an email address.');
  const times = recent(resetTimes, userId, 60 * 60_000, now);
  if (times.length >= 2) throw new Error('two password resets were already asked for in the last hour; check your email');
  await request('POST', 'password/recovery', undefined, { email });
  times.push(now);
}

// ── Linking an account ───────────────────────────────────────────────

/** Starts a login for an NTU account: returns the NTU sign-in page to open. The password stays in the person's browser. */
export async function startLogin(email: string): Promise<{ kind: 'sso'; url: string } | { kind: 'password' }> {
  if (!/^[^\s@]{1,64}@[^\s@]{3,190}$/.test(email)) throw new Error('That does not look like an email address.');
  let data: Record<string, unknown>;
  try {
    data = ((await request('POST', 'auth/ad/verify', undefined, { email })).data ?? {}) as Record<string, unknown>;
  } catch (error) {
    if (error instanceof AirconError && error.status === 404) throw new Error('That email is not registered with the hall aircon service.');
    throw error;
  }
  if (!data.ad_status) return { kind: 'password' };
  const url = typeof data.login_url === 'string' && data.login_url ? data.login_url : SAML_PREFIX;
  if (!/^https:\/\/[^\s]+$/.test(url)) throw new Error('The aircon service sent a sign-in address I will not pass on.');
  return { kind: 'sso', url };
}

/** Finishes the login with the address the browser ended on, checks the session works, and keeps it for this person only. */
export async function finishLogin(userId: number, redirectUrl: string): Promise<AirconStatus> {
  const url = redirectUrl.trim();
  if (!url.startsWith(SAML_PREFIX) || url.length <= SAML_PREFIX.length) throw new Error(`That is not the address I need. It starts with ${SAML_PREFIX}`);
  const data = ((await request('POST', 'auth/ad/callback', undefined, { hash: url.slice(SAML_PREFIX.length), fcm_token: '' })).data ?? {}) as Record<string, unknown>;
  if (typeof data.token !== 'string' || !data.token) throw new Error('The aircon service did not start a session. Start again with /aircon login <your NTU email>.');
  return linkToken(userId, data.token);
}

/** Keeps a session token for this person after checking that it works. */
export async function linkToken(userId: number, token: string): Promise<AirconStatus> {
  const status = await fetchStatus(token);
  setPersonalAccount(userId, SERVICE, token);
  console.log(`[Aircon] user ${userId} linked their aircon`);
  return status;
}

/** Forgets the person's session here. With `endSession` it is also logged out at the service (every device using that token). */
export async function unlink(userId: number, endSession: boolean): Promise<string> {
  const account = personalAccount(userId, SERVICE);
  if (!account) return 'No aircon is linked to you.';
  let note = '';
  if (endSession) {
    try {
      await request('POST', 'auth/logout', account.token);
      note = ' and logged out at the aircon service';
    } catch (error) {
      note = ` (the service did not confirm the logout: ${(error as Error).message})`;
    }
  }
  removePersonalAccount(userId, SERVICE);
  cancelTimers(userId, 'all');
  revokeTasks(userId, 'all');
  console.log(`[Aircon] user ${userId} unlinked their aircon`);
  return `Your aircon is unlinked here${note}. Your timers and task permissions are cancelled.`;
}

// ── Something waiting for its owner's tap ────────────────────────────

/** When a timer acts: once after some minutes, or again and again on set weekdays at a local time. */
export interface Repeat {
  /** 0 = Sunday … 6 = Saturday. */
  days: number[];
  hour: number;
  minute: number;
}
export type TimerWhen = { afterMinutes: number } | { repeat: Repeat };

export interface PendingChange {
  id: string;
  userId: number;
  who: string;
  chatId: number;
  threadId?: number;
  changes: AirconChanges;
  /** Carry it out later (a timer) instead of at once. */
  when?: TimerWhen;
  /** Instead of a change: let this scheduled task of theirs use their aircon by itself. */
  task?: { id: string; text: string };
  /** Instead of a change: a top-up, or pairing with / becoming the Room Account holder of an aircon. */
  account?: { action: 'topup'; amount: number; method: TopUpMethod } | { action: AccountAction; code: string };
  createdAt: number;
}

const CONFIRM_TTL_MS = 10 * 60_000;
const pendingChanges = new Map<string, PendingChange>();

/**
 * What became of each card, for the run that posted it. People often tap while the run is still
 * working (seen 4 Dec: a pairing was done but the answer, written after, still said it was not),
 * so the run waits a little for the tap and reports the outcome instead of "tap the card".
 */
const cardOutcomes = new Map<string, { settle: (text: string) => void; outcome: Promise<string> }>();

function forgetCard(id: string): void {
  pendingChanges.delete(id);
  cardOutcomes.delete(id);
}

export function requestConfirmation(input: Omit<PendingChange, 'id' | 'createdAt'>, now = Date.now()): PendingChange {
  for (const [id, p] of pendingChanges) if (now - p.createdAt > CONFIRM_TTL_MS) forgetCard(id);
  // A person never has more than a few cards open: the oldest gives way.
  const mine = [...pendingChanges.values()].filter((p) => p.userId === input.userId).sort((a, b) => a.createdAt - b.createdAt);
  while (mine.length >= 3) forgetCard(mine.shift()!.id);
  const pending: PendingChange = { ...input, id: randomBytes(8).toString('hex'), createdAt: now };
  pendingChanges.set(pending.id, pending);
  let settle!: (text: string) => void;
  const outcome = new Promise<string>((resolve) => (settle = resolve));
  cardOutcomes.set(pending.id, { settle, outcome });
  return pending;
}

/** The card's outcome (what it shows once answered and carried out), or undefined if it is not answered within `waitMs`. */
export async function cardOutcome(id: string, waitMs = timing.cardWaitMs): Promise<string | undefined> {
  const entry = cardOutcomes.get(id);
  if (!entry) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), waitMs)));
  try {
    return await Promise.race([entry.outcome, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Records what a card ended in, for a run that may be waiting on it. */
export function settleCard(id: string, text: string): void {
  cardOutcomes.get(id)?.settle(text);
  cardOutcomes.delete(id);
}

export function describeWhen(when: TimerWhen): string {
  return 'repeat' in when ? describeRepeat(when.repeat) : `in ${formatMinutes(when.afterMinutes)}`;
}

/** What a card asks, without the question mark (the card keeps this line once it is answered). */
export function pendingSubject(p: PendingChange): string {
  if (p.account?.action === 'topup') return `💳 Top up ${p.who}'s aircon wallet with $${p.account.amount} by ${p.account.method === 'paynow' ? 'PayNow QR' : 'card'}`;
  if (p.account?.action === 'pair') return `❄️ Pair ${p.who}'s account with aircon ${p.account.code.toUpperCase()} (they then control it, paid from their wallet)`;
  if (p.account?.action === 'room_account') return `❄️ Make ${p.who} the Room Account holder of aircon ${p.account.code.toUpperCase()} (the room remote is then paid from their wallet)`;
  if (p.task) return `❄️ Let scheduled task [${p.task.id}] control ${p.who}'s aircon by itself each time it runs\n"${p.task.text.replace(/\s+/g, ' ').slice(0, 400)}"`;
  return `❄️ ${p.who}'s aircon: ${describeChanges(p.changes)}${p.when ? ` ${describeWhen(p.when)}` : ''}`;
}

export function describePending(p: PendingChange): string {
  return `${pendingSubject(p)}?\nOnly ${p.who} can confirm this (within 10 minutes).`;
}

/** Takes the card when its owner answers it. Whose aircon it is was fixed when the card was made; only that person's tap counts. */
export function answerConfirmation(id: string, fromUserId: number, now = Date.now()): { kind: 'ok'; pending: PendingChange } | { kind: 'refused'; why: string } {
  const pending = pendingChanges.get(id);
  if (!pending || now - pending.createdAt > CONFIRM_TTL_MS) {
    pendingChanges.delete(id);
    return { kind: 'refused', why: 'This request is no longer waiting. Ask again.' };
  }
  if (pending.userId !== fromUserId) return { kind: 'refused', why: `Only ${pending.who} can confirm a change to their own aircon.` };
  pendingChanges.delete(id);
  return { kind: 'ok', pending };
}

// ── Local time ───────────────────────────────────────────────────────

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** The weekday (0 = Sunday) and minutes since midnight in the bot's timezone. */
function localClock(ms: number, timeZone: string): { weekday: number; minutes: number } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', { timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ms)).map((p) => [p.type, p.value]),
  );
  return { weekday: WEEKDAYS.indexOf(parts.weekday), minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

/**
 * Minutes from now until the clock next shows hour:minute in the bot's timezone: the next time at
 * all, or on a given weekday (0 = Sunday), or tomorrow.
 */
export function minutesUntil(at: { hour: number; minute: number }, now = new Date(), timeZone = config.SECRETARY_TIMEZONE, day?: number | 'tomorrow'): number {
  const current = localClock(now.getTime(), timeZone);
  const sameDay = at.hour * 60 + at.minute - current.minutes;
  if (day === 'tomorrow') return sameDay + 1440;
  if (day !== undefined) {
    const diff = ((day - current.weekday + 7) % 7) * 1440 + sameDay;
    return diff <= 0 ? diff + 7 * 1440 : diff;
  }
  return sameDay <= 0 ? sameDay + 1440 : sameDay;
}

/** The next moment (ms) a repeating timer acts, strictly after `now`. */
export function nextOccurrence(repeat: Repeat, now = Date.now(), timeZone = config.SECRETARY_TIMEZONE): number {
  let minutes = minutesUntil(repeat, new Date(now), timeZone);
  for (let i = 0; i < 8; i++) {
    const when = Math.floor((now + minutes * 60_000) / 60_000) * 60_000;
    if (repeat.days.includes(localClock(when, timeZone).weekday)) return when;
    minutes += 1440;
  }
  throw new Error('A repeating timer needs at least one day of the week.');
}

const pad = (n: number) => String(n).padStart(2, '0');

export function describeRepeat(repeat: Repeat): string {
  const days = [...new Set(repeat.days)].sort((a, b) => a - b);
  const set = days.join(',');
  const which = days.length === 7 ? 'every day' : set === '1,2,3,4,5' ? 'on weekdays' : set === '0,6' ? 'at weekends' : `every ${days.map((d) => WEEKDAYS[d]).join(', ')}`;
  return `${which} at ${pad(repeat.hour)}:${pad(repeat.minute)}`;
}

export function repeatProblem(repeat: Repeat): string | undefined {
  if (!Array.isArray(repeat.days) || !repeat.days.length || repeat.days.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) return 'A repeating timer needs its days of the week.';
  if (!Number.isInteger(repeat.hour) || repeat.hour < 0 || repeat.hour > 23 || !Number.isInteger(repeat.minute) || repeat.minute < 0 || repeat.minute > 59) return 'That is not a time of day.';
  return undefined;
}

// ── Timers: a change at a set time, once or repeating, carried out without Claude ──

export interface AirconTimer {
  id: string;
  userId: number;
  who: string;
  /** Where the outcome is posted. */
  chatId: number;
  threadId?: number;
  changes: AirconChanges;
  /** When it acts next (ms). */
  at: number;
  /** Set for a repeating timer; a one-off has none and is removed once it has acted. */
  repeat?: Repeat;
}

const MAX_TIMERS = 30;
export const MAX_TIMER_MINUTES = 366 * 24 * 60;
/** A timer that came due while the bot was down still runs if it is no later than this. */
const TIMER_GRACE_MS = 15 * 60_000;

let timers: AirconTimer[] | null = null;

function timersPath(): string {
  return path.join(config.DATA_DIR, 'aircon-timers.json');
}

function loadTimers(): AirconTimer[] {
  if (timers) return timers;
  try {
    const parsed = JSON.parse(fs.readFileSync(timersPath(), 'utf8'));
    timers = Array.isArray(parsed) ? (parsed as AirconTimer[]) : [];
  } catch {
    timers = [];
  }
  return timers;
}

function saveTimers(): void {
  fs.mkdirSync(config.DATA_DIR, { recursive: true });
  atomicWriteFileSync(timersPath(), JSON.stringify(loadTimers(), null, 2), { mode: 0o600 });
}

export function formatMinutes(minutes: number): string {
  const d = Math.floor(minutes / 1440);
  const h = Math.floor((minutes % 1440) / 60);
  const m = minutes % 60;
  return [d ? `${d} d` : '', h ? `${h} h` : '', m || (!d && !h) ? `${m} min` : ''].filter(Boolean).join(' ');
}

export function addTimer(input: Omit<AirconTimer, 'id' | 'at' | 'repeat'>, when: TimerWhen, now = Date.now()): AirconTimer {
  const problem = changesProblem(input.changes) ?? ('repeat' in when ? repeatProblem(when.repeat) : undefined);
  if (problem) throw new Error(problem);
  if (!('repeat' in when) && (!Number.isInteger(when.afterMinutes) || when.afterMinutes < 1 || when.afterMinutes > MAX_TIMER_MINUTES)) {
    throw new Error('A timer is set at least 1 minute and at most a year ahead.');
  }
  if (!hasAircon(input.userId)) throw new NotLinked();
  const all = loadTimers();
  if (all.filter((t) => t.userId === input.userId).length >= MAX_TIMERS) throw new Error(`You already have ${MAX_TIMERS} aircon timers. Cancel one first: /aircon timers`);
  const timer: AirconTimer =
    'repeat' in when
      ? { ...input, id: randomBytes(2).toString('hex'), at: nextOccurrence(when.repeat, now), repeat: { ...when.repeat, days: [...new Set(when.repeat.days)].sort((a, b) => a - b) } }
      : { ...input, id: randomBytes(2).toString('hex'), at: now + when.afterMinutes * 60_000 };
  all.push(timer);
  saveTimers();
  console.log(`[Aircon] user ${input.userId} set timer ${timer.id}: ${describeChanges(input.changes)} ${describeWhen(when)}`);
  return timer;
}

export function listTimers(userId: number): AirconTimer[] {
  return loadTimers().filter((t) => t.userId === userId).sort((a, b) => a.at - b.at);
}

export function cancelTimers(userId: number, which: string): number {
  const all = loadTimers();
  const keep = all.filter((t) => t.userId !== userId || (which !== 'all' && t.id !== which.toLowerCase()));
  const removed = all.length - keep.length;
  if (removed) {
    timers = keep;
    saveTimers();
  }
  return removed;
}

/**
 * Timers whose time has come. A one-off is removed; a repeating one moves on to its next time.
 * `late` ones came due too long ago (the bot was down) and are not acted on.
 */
export function takeDueTimers(now = Date.now()): Array<{ timer: AirconTimer; late: boolean }> {
  const all = loadTimers();
  const due = all.filter((t) => t.at <= now);
  if (!due.length) return [];
  const taken = due.map((timer) => ({ timer: { ...timer }, late: now - timer.at > TIMER_GRACE_MS }));
  timers = all.filter((t) => t.at > now || t.repeat);
  for (const t of timers) if (t.at <= now && t.repeat) t.at = nextOccurrence(t.repeat, now);
  saveTimers();
  return taken;
}

// ── Scheduled tasks their owner let use the aircon ───────────────────

/**
 * A scheduled task (schedule.ts) runs the assistant with nobody asking, so by default it has no
 * aircon. The person who created a task can let that one task control their own unit. The
 * permission is tied to the task exactly as it was allowed (id, creation time, creator, text):
 * anything else, including a task remade with other words, has none.
 */
export interface TaskRef {
  id: string;
  kind: string;
  text: string;
  createdAt: string;
  createdById?: number;
}

interface TaskPermission {
  userId: number;
  who: string;
  chatId: number;
  taskId: string;
  fingerprint: string;
  text: string;
  allowedAt: string;
}

let permissions: TaskPermission[] | null = null;

function permissionsPath(): string {
  return path.join(config.DATA_DIR, 'aircon-tasks.json');
}

function loadPermissions(): TaskPermission[] {
  if (permissions) return permissions;
  try {
    const parsed = JSON.parse(fs.readFileSync(permissionsPath(), 'utf8'));
    permissions = Array.isArray(parsed) ? (parsed as TaskPermission[]) : [];
  } catch {
    permissions = [];
  }
  return permissions;
}

function savePermissions(): void {
  fs.mkdirSync(config.DATA_DIR, { recursive: true });
  atomicWriteFileSync(permissionsPath(), JSON.stringify(loadPermissions(), null, 2), { mode: 0o600 });
}

const fingerprintOf = (task: TaskRef): string => createHash('sha256').update([task.id, task.createdAt, String(task.createdById), task.text].join('\n')).digest('hex');

/** Why this person cannot let this task use their aircon, or undefined. */
export function taskProblem(userId: number, task: TaskRef | undefined): string | undefined {
  if (!task) return 'There is no scheduled task with that id in this group.';
  if (task.kind !== 'task') return 'Only a scheduled task (the assistant running an instruction) can be given the aircon; for a plain "do this at that time" use an aircon timer.';
  if (task.createdById !== userId) return 'Only the person who set up a scheduled task can let it use their own aircon.';
  if (!hasAircon(userId)) return HOW_TO_LINK;
  return undefined;
}

export function allowTask(userId: number, who: string, chatId: number, task: TaskRef): void {
  const problem = taskProblem(userId, task);
  if (problem) throw new Error(problem);
  permissions = loadPermissions().filter((p) => !(p.chatId === chatId && p.taskId === task.id));
  permissions.push({ userId, who, chatId, taskId: task.id, fingerprint: fingerprintOf(task), text: task.text.slice(0, 300), allowedAt: new Date().toISOString() });
  savePermissions();
  console.log(`[Aircon] user ${userId} let scheduled task ${task.id} in ${chatId} use their aircon`);
}

/** Whose aircon this task may control when it runs: its creator's, if they allowed exactly this task. */
export function taskAirconUser(chatId: number, task: TaskRef): number | undefined {
  const p = loadPermissions().find((x) => x.chatId === chatId && x.taskId === task.id);
  if (!p || task.kind !== 'task' || task.createdById !== p.userId || p.fingerprint !== fingerprintOf(task)) return undefined;
  return hasAircon(p.userId) ? p.userId : undefined;
}

export function revokeTasks(userId: number, which: string): number {
  const all = loadPermissions();
  const keep = all.filter((p) => p.userId !== userId || (which !== 'all' && p.taskId !== which.toLowerCase()));
  const removed = all.length - keep.length;
  if (removed) {
    permissions = keep;
    savePermissions();
  }
  return removed;
}

/** The tasks a person has allowed. `exists` says whether a task is still there; those that are gone are dropped. */
export function listAllowedTasks(userId: number, exists: (chatId: number, taskId: string) => boolean): Array<{ chatId: number; taskId: string; text: string }> {
  const all = loadPermissions();
  const keep = all.filter((p) => exists(p.chatId, p.taskId));
  if (keep.length !== all.length) {
    permissions = keep;
    savePermissions();
  }
  return keep.filter((p) => p.userId === userId).map((p) => ({ chatId: p.chatId, taskId: p.taskId, text: p.text }));
}

// ── The /aircon command, parsed ──────────────────────────────────────

export type AirconCommand =
  | { kind: 'status' | 'help' | 'topups' | 'inbox' | 'unlink' | 'logout' | 'timers' }
  | { kind: 'usage'; limit: number }
  | { kind: 'login'; email: string }
  | { kind: 'token'; token: string }
  | { kind: 'cancel' | 'revoke'; which: string }
  | { kind: 'faq' | 'info' }
  | { kind: 'topup'; amount: number; method: TopUpMethod }
  | { kind: 'pair' | 'roomaccount'; code: string; confirm: boolean }
  | { kind: 'resetpassword'; email: string }
  | {
      kind: 'set';
      changes: AirconChanges;
      /** "in 2h" */
      afterMinutes?: number;
      /** "at 18:30", optionally with `day` (one-off) or `repeat` (those weekdays, every week). */
      at?: { hour: number; minute: number };
      day?: number | 'tomorrow';
      repeat?: number[];
    }
  | { kind: 'error'; text: string };

const FAN_WORDS: Record<string, FanLevel> = {
  a: 'A', auto: 'A', l: 'L', low: 'L', lm: 'LM', m: 'M', med: 'M', medium: 'M', mid: 'M', mh: 'MH', h: 'H', high: 'H', max: 'H',
};

const MODE_WORDS: Record<string, AirconMode> = {
  cool: 'cool', cooling: 'cool', fan: 'fan', fanonly: 'fan', 'fan-only': 'fan', auto: 'auto', dry: 'dry', dehumidify: 'dry', dehumidifier: 'dry', dehumid: 'dry',
};
/** Mode words that need no "mode" before them ("/aircon dry"); "fan" alone is the fan speed. */
const BARE_MODES: Record<string, AirconMode> = {
  cool: 'cool', dry: 'dry', dehumidify: 'dry', dehumidifier: 'dry', auto: 'auto', fanonly: 'fan', 'fan-only': 'fan',
};

const DAY_WORDS: Record<string, number> = {
  sun: 0, sunday: 0, mon: 1, monday: 1, tue: 2, tues: 2, tuesday: 2, wed: 3, wednesday: 3, thu: 4, thur: 4, thurs: 4, thursday: 4, fri: 5, friday: 5, sat: 6, saturday: 6,
};

export const AIRCON_USAGE =
  '/aircon — status and balance\n' +
  '/aircon on | off\n' +
  '/aircon 24 — set the temperature (16 to 30)\n' +
  '/aircon fan auto|low|lm|medium|mh|high\n' +
  '/aircon swing on|off\n' +
  '/aircon dry | cool | auto | fan only (or /aircon mode dry) — the mode\n' +
  'Several at once: /aircon on 24 fan high\n' +
  'Later, once: /aircon off in 2h, /aircon on 24 at 18:30, /aircon off at 6am tomorrow, /aircon on at 7pm sat, /aircon off in 3d\n' +
  'Repeating: /aircon off at 6am daily, /aircon on 24 at 18:00 weekdays, /aircon off at 9am every mon,wed,fri\n' +
  '/aircon timers, /aircon cancel <id>|all, /aircon revoke <task id>|all\n' +
  '/aircon topup 20 — PayNow QR ($10 to $50; the wallet holds $50), /aircon topup 20 card — a card payment link\n' +
  '/aircon pair <code> — pair your account with a room\'s aircon (the code with its QR, e.g. NYC-22-07-26-01)\n' +
  '/aircon roomaccount <code> — become the Room Account holder (you then pay when the room remote is used)\n' +
  '/aircon faq, /aircon info — the service\'s own answers, prices, limits, manual and help desk\n' +
  '/aircon usage [n], /aircon topups, /aircon inbox\n' +
  'In a private chat with me: /aircon login <NTU email>, /aircon unlink, /aircon logout, /aircon resetpassword <email> (password accounts)';

const TIME_UNIT = /^(d|days?|h|hours?|hrs?|m|min|mins|minutes)$/;
const COMPACT_DURATION = /^(\d+(d|days?|h|hours?|hrs?|m|min|mins|minutes))+$/;

/** "2h", "90m", "1h30m", "3d" as minutes; undefined if it is not a length of time. */
function parseDuration(word: string): number | undefined {
  const m = word.replace(/days?/g, 'd').replace(/hours?|hrs?/g, 'h').replace(/minutes|mins|min/g, 'm').match(/^(?:(\d{1,3})d)?(?:(\d{1,2})h)?(?:(\d{1,4})m)?$/);
  if (!m || (m[1] === undefined && m[2] === undefined && m[3] === undefined)) return undefined;
  return Number(m[1] ?? 0) * 1440 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0);
}

/** "18:30", "18.30", "6pm", "6:30pm" as a time of day. */
export function parseClock(word: string): { hour: number; minute: number } | undefined {
  const m = word.match(/^(\d{1,2})(?:[:.](\d{2}))?(am|pm)?$/);
  if (!m) return undefined;
  let hour = Number(m[1]);
  const minute = Number(m[2] ?? 0);
  if (m[3]) {
    if (hour < 1 || hour > 12) return undefined;
    hour = (hour % 12) + (m[3] === 'pm' ? 12 : 0);
  }
  return hour > 23 || minute > 59 ? undefined : { hour, minute };
}

export function parseAirconCommand(args: string): AirconCommand {
  const raw = args.trim().split(/\s+/).filter(Boolean);
  const words = raw.map((w) => w.toLowerCase());
  const bad = (why: string): AirconCommand => ({ kind: 'error', text: `${why}\n\n${AIRCON_USAGE}` });
  if (!words.length) return { kind: 'status' };
  switch (words[0]) {
    case 'status':
    case 'balance':
      return { kind: 'status' };
    case 'help':
      return { kind: 'help' };
    case 'topups':
      return { kind: 'topups' };
    case 'topup':
    case 'top-up': {
      if (!words[1]) return { kind: 'topups' };
      const amount = Number(words[1].replace(/^\$|\.0+$/g, ''));
      if (!TOPUP_AMOUNTS.includes(amount as (typeof TOPUP_AMOUNTS)[number])) return bad('A top-up is $10, $20, $30, $40 or $50, e.g. /aircon topup 20 (PayNow QR) or /aircon topup 20 card.');
      const way = words[2] ?? 'paynow';
      if (!['paynow', 'qr', 'card', 'visa', 'mastercard', 'credit', 'debit'].includes(way)) return bad('Pay by paynow (a QR code) or card.');
      return { kind: 'topup', amount, method: ['paynow', 'qr'].includes(way) ? 'paynow' : 'card' };
    }
    case 'pair':
    case 'roomaccount':
    case 'room-account': {
      const code = raw[1] ?? '';
      if (!AIRCON_CODE.test(code)) return bad(`Which aircon? /aircon ${words[0] === 'pair' ? 'pair' : 'roomaccount'} <code>, the code printed with the QR in the room, e.g. NYC-22-07-26-01.`);
      return { kind: words[0] === 'pair' ? 'pair' : 'roomaccount', code, confirm: words[2] === 'confirm' };
    }
    case 'faq':
      return { kind: 'faq' };
    case 'info':
    case 'price':
    case 'prices':
    case 'manual':
      return { kind: 'info' };
    case 'resetpassword':
    case 'reset-password':
      return raw[1] ? { kind: 'resetpassword', email: raw[1] } : bad('Use /aircon resetpassword <email>, in a private chat with me.');
    case 'inbox':
    case 'notifications':
      return { kind: 'inbox' };
    case 'usage':
    case 'history':
      return { kind: 'usage', limit: /^\d{1,2}$/.test(words[1] ?? '') ? Number(words[1]) : 10 };
    case 'timers':
    case 'timer':
      return { kind: 'timers' };
    case 'cancel':
      return words[1] ? { kind: 'cancel', which: words[1] } : bad('Which timer? /aircon cancel <id> or /aircon cancel all');
    case 'revoke':
      return words[1] ? { kind: 'revoke', which: words[1] } : bad('Which scheduled task? /aircon revoke <task id> or /aircon revoke all');
    case 'unlink':
      return { kind: 'unlink' };
    case 'logout':
      return { kind: 'logout' };
    case 'login':
    case 'link':
      return raw[1] ? { kind: 'login', email: raw[1] } : bad('Use /aircon login <your NTU email>, in a private chat with me.');
    case 'token':
      return raw[1] ? { kind: 'token', token: raw[1] } : bad('Use /aircon token <session token>, in a private chat with me.');
  }

  const changes: AirconChanges = {};
  let afterMinutes: number | undefined;
  let at: { hour: number; minute: number } | undefined;
  const days: number[] = [];
  let every = false;
  let tomorrow = false;
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    const next = words[i + 1];
    const dayList = word.split(',').filter(Boolean);
    if (word === 'on' || word === 'off') {
      if (changes.power) return bad('Say on or off once.');
      changes.power = word;
    } else if (word === 'fan' && (next === 'only' || next === 'mode')) {
      if (changes.mode) return bad('Give one mode.');
      changes.mode = 'fan';
      i++;
    } else if (word === 'fan') {
      const level = FAN_WORDS[next ?? ''];
      if (!level) return bad('Fan speed: auto, low, lm, medium, mh or high.');
      changes.fan = level;
      i++;
    } else if (word === 'mode') {
      const mode = Object.hasOwn(MODE_WORDS, next ?? '') ? MODE_WORDS[next!] : undefined;
      if (!mode) return bad('Mode: cool, fan, auto or dry (there is no heat).');
      if (changes.mode) return bad('Give one mode.');
      changes.mode = mode;
      i++;
    } else if (Object.hasOwn(BARE_MODES, word)) {
      if (changes.mode) return bad('Give one mode.');
      changes.mode = BARE_MODES[word];
    } else if (REMOTE_ONLY.test(word)) {
      return { kind: 'error', text: REMOTE_ONLY_ANSWER };
    } else if (word === 'swing') {
      if (next !== 'on' && next !== 'off') return bad('Swing: on or off.');
      changes.swing = next;
      i++;
    } else if (word === 'in') {
      // "in 2h", "in 1h30m", "in 90 min", "in 3 days", "in 45" (minutes). A bare number after a
      // length of time is left alone: in "off in 2h 24" the 24 is not minutes.
      const parts: string[] = [];
      for (;;) {
        const a = words[i + 1];
        const b = words[i + 2];
        if (a === undefined) break;
        if (COMPACT_DURATION.test(a)) {
          parts.push(a);
          i += 1;
        } else if (/^\d+$/.test(a) && b !== undefined && TIME_UNIT.test(b)) {
          parts.push(a + b);
          i += 2;
        } else if (/^\d+$/.test(a) && !parts.length) {
          parts.push(`${a}m`);
          i += 1;
          break;
        } else break;
      }
      afterMinutes = parseDuration(parts.join(''));
      if (afterMinutes === undefined || afterMinutes < 1 || afterMinutes > MAX_TIMER_MINUTES) return bad('How long from now? E.g. "in 45m", "in 2h" or "in 3d".');
    } else if (word === 'at') {
      at = parseClock(next ?? '');
      if (!at) return bad('At what time? E.g. "at 18:30" or "at 6am".');
      i++;
    } else if (word === 'daily' || word === 'everyday' || (word === 'every' && next === 'day')) {
      every = true;
      days.push(0, 1, 2, 3, 4, 5, 6);
      if (word === 'every') i++;
    } else if (word === 'weekdays' || word === 'weekday') {
      every = true;
      days.push(1, 2, 3, 4, 5);
    } else if (word === 'weekends' || word === 'weekend') {
      every = true;
      days.push(0, 6);
    } else if (word === 'every' || word === 'each') {
      every = true;
    } else if (word === 'tomorrow' || word === 'tmr' || word === 'tmrw') {
      tomorrow = true;
    } else if (dayList.length && dayList.every((d) => d in DAY_WORDS)) {
      days.push(...dayList.map((d) => DAY_WORDS[d]));
    } else if (['temp', 'temperature', 'set', 'to', 'today', 'tonight', 'and', 'morning', 'night', 'evening'].includes(word)) {
      // filler
    } else if (/^\d{1,2}(°?c|°)?$/.test(word)) {
      changes.temperature = Number.parseInt(word, 10);
    } else {
      return bad(`I do not know "${raw[i]}".`);
    }
  }
  const unique = [...new Set(days)].sort((a, b) => a - b);
  const repeating = unique.length > 0 && (every || unique.length > 1);
  if (every && !unique.length) return bad('Every which day? E.g. "daily", "weekdays" or "every mon,wed".');
  if ((unique.length || tomorrow) && !at) return bad('At what time? E.g. "at 6am daily" or "at 18:30 tomorrow".');
  if (at && afterMinutes !== undefined) return bad('Give either "in …" or "at …", not both.');
  if (tomorrow && unique.length) return bad('Give either a day of the week or "tomorrow", not both.');
  const problem = changesProblem(changes);
  if (problem) return bad(problem);
  return {
    kind: 'set',
    changes,
    ...(afterMinutes !== undefined ? { afterMinutes } : {}),
    ...(at ? { at } : {}),
    ...(repeating ? { repeat: unique } : unique.length ? { day: unique[0] } : tomorrow ? { day: 'tomorrow' as const } : {}),
  };
}

/** When a parsed "set" command should act: undefined for now, otherwise the timer it asks for. */
export function whenOf(command: Extract<AirconCommand, { kind: 'set' }>, now = new Date()): TimerWhen | undefined {
  if (command.afterMinutes !== undefined) return { afterMinutes: command.afterMinutes };
  if (!command.at) return undefined;
  if (command.repeat) return { repeat: { days: command.repeat, ...command.at } };
  return { afterMinutes: minutesUntil(command.at, now, config.SECRETARY_TIMEZONE, command.day) };
}

/**
 * True when the text itself talks about the aircon. The assistant may change a person's aircon at
 * once only when that person's own typed message does; anything else waits for their tap.
 */
export function mentionsAircon(words: string | undefined): boolean {
  return Boolean(words) && /\bair[\s-]?con|\ba\/?c\b/i.test(words!);
}

/** For tests. */
export function resetAirconState(): void {
  powerTimes.clear();
  commandTimes.clear();
  pendingChanges.clear();
  timers = null;
  permissions = null;
}
