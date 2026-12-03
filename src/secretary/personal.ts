/**
 * Personal accounts: a login that belongs to one person, not to a group.
 *
 * A group secret (secrets.ts) is an environment variable in the group's machine, so everyone
 * who can ask the secretary to run a command can use it or print it. That is the wrong place
 * for something only one person may use (their hall aircon, say). A personal account is:
 *
 *   - kept by Telegram user id (never by username: those change hands),
 *   - stored in DATA_DIR/personal.json (mode 0600), outside every folder a sandbox can see,
 *   - never put in an environment, a prompt, a transcript or a backup,
 *   - only ever read by code in the bot itself, for the person Telegram says is asking.
 *
 * The person who runs the server can read this file, like everything else on it.
 */

import * as fs from 'fs';
import * as path from 'path';
import { config } from '../config.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';

export interface PersonalAccount {
  token: string;
  linkedAt: string;
}

type PersonalFile = Record<string, Record<string, PersonalAccount>>;

const SERVICE_NAME = /^[a-z][a-z0-9-]{1,31}$/;
const MAX_TOKEN_LENGTH = 8000;

let cache: PersonalFile | null = null;

function filePath(): string {
  return path.join(config.DATA_DIR, 'personal.json');
}

function load(): PersonalFile {
  if (cache) return cache;
  try {
    cache = JSON.parse(fs.readFileSync(filePath(), 'utf8')) as PersonalFile;
  } catch {
    cache = {};
  }
  return cache;
}

function save(): void {
  fs.mkdirSync(config.DATA_DIR, { recursive: true });
  atomicWriteFileSync(filePath(), JSON.stringify(load(), null, 2), { mode: 0o600 });
}

function validUser(userId: number): boolean {
  return Number.isSafeInteger(userId) && userId > 0;
}

export function setPersonalAccount(userId: number, service: string, token: string): void {
  if (!validUser(userId)) throw new Error('A personal account needs a person.');
  if (!SERVICE_NAME.test(service)) throw new Error('Unknown kind of account.');
  if (!token || token.length > MAX_TOKEN_LENGTH || /\s/.test(token)) throw new Error('That does not look like a token.');
  const all = load();
  (all[String(userId)] ??= {})[service] = { token, linkedAt: new Date().toISOString() };
  save();
}

/** The person's own account, or undefined. Only ever call this with the id Telegram gave for the person acting. */
export function personalAccount(userId: number | undefined, service: string): PersonalAccount | undefined {
  if (userId === undefined || !validUser(userId)) return undefined;
  return load()[String(userId)]?.[service];
}

export function removePersonalAccount(userId: number, service: string): boolean {
  const all = load();
  const mine = all[String(userId)];
  if (!mine?.[service]) return false;
  delete mine[service];
  if (!Object.keys(mine).length) delete all[String(userId)];
  save();
  return true;
}

/** For tests. */
export function resetPersonalCache(): void {
  cache = null;
}
