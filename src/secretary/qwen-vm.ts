/**
 * Commands on the server itself that /qwen proposes (owner's choice): each is posted as a card
 * with the exact command, and only the bot's owner can run it (✅). The bot then writes a request
 * under DATA_DIR/qwen-vm/requests/, which the host's binjaibot-qwen-vm service runs as root
 * (deploy/qwen-vm.py: off unless QWEN_VM_ENABLED=true in the host's .env, each request once, within
 * 15 minutes of the approval, commands matching QWEN_VM_DENY refused, everything logged), and
 * posts the output when the host writes results/<id>.json.
 *
 * Sensitive file (deploy.ts SENSITIVE / deploy.sh SENSITIVE_RE): a self-deploy may not change it.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { config } from '../config.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { isOwner } from './state.js';

export const VM_COMMAND_MAX = 2000;
export const VM_PER_RUN = 3;
/** A card can be approved for an hour; the host refuses a request older than 15 minutes. */
const CARD_TTL_MS = 60 * 60_000;

export interface VmProposal {
  id: string;
  chatId: number;
  threadId?: number;
  messageId?: number;
  command: string;
  why: string;
  asker: string;
  createdAt: number;
  status: 'waiting' | 'running' | 'done' | 'refused';
  decidedBy?: string;
}

function vmDir(...parts: string[]): string {
  return path.join(config.DATA_DIR, 'qwen-vm', ...parts);
}

function load(): Record<string, VmProposal> {
  try {
    return JSON.parse(fs.readFileSync(vmDir('proposals.json'), 'utf8')) as Record<string, VmProposal>;
  } catch {
    return {};
  }
}

function save(all: Record<string, VmProposal>): void {
  fs.mkdirSync(vmDir(), { recursive: true });
  const now = Date.now();
  // Finished cards are kept a day, so a late tap gets a clear answer.
  for (const [id, p] of Object.entries(all)) if (now - p.createdAt > 24 * 3600_000) delete all[id];
  atomicWriteFileSync(vmDir('proposals.json'), JSON.stringify(all, null, 1));
}

export function newVmProposal(chatId: number, threadId: number | undefined, command: string, why: string, asker: string): VmProposal {
  const text = command.trim();
  if (!text) throw new Error('empty command');
  if (text.length > VM_COMMAND_MAX) throw new Error(`the command is longer than ${VM_COMMAND_MAX} characters`);
  const p: VmProposal = {
    id: crypto.randomBytes(8).toString('hex'),
    chatId,
    threadId,
    command: text,
    why: why.replace(/\s+/g, ' ').trim().slice(0, 300),
    asker,
    createdAt: Date.now(),
    status: 'waiting',
  };
  const all = load();
  all[p.id] = p;
  save(all);
  return p;
}

export function setVmCardMessage(id: string, messageId: number): void {
  const all = load();
  if (all[id]) {
    all[id].messageId = messageId;
    save(all);
  }
}

export function renderVmCard(p: VmProposal): string {
  const state =
    p.status === 'waiting' ? 'Only the bot owner can run it.' : p.status === 'running' ? `▶️ Approved by ${p.decidedBy}, running…` : p.status === 'done' ? `✅ Ran (approved by ${p.decidedBy}).` : `❌ Not run${p.decidedBy ? ` (${p.decidedBy})` : ''}.`;
  return `🖥 Qwen wants to run this on the server (as root):\n\n${p.command}\n\nWhy: ${p.why || '(no reason given)'}\nAsked by ${p.asker} via /qwen\n\n${state}`;
}

export type VmDecision = { kind: 'refused'; why: string } | { kind: 'approved' | 'declined'; proposal: VmProposal };

/** A tap on a card. Only the owner's own Telegram id counts, and a card runs once. */
export function decideVm(id: string, userId: number, label: string, ok: boolean, now = Date.now(), messageId?: number): VmDecision {
  const all = load();
  const p = all[id];
  if (!p) return { kind: 'refused', why: 'This server command is no longer known.' };
  if (!isOwner(userId)) return { kind: 'refused', why: 'Only the bot owner can decide on server commands.' };
  if (messageId !== undefined && p.messageId !== messageId) return { kind: 'refused', why: 'This card does not match the command.' };
  if (p.status !== 'waiting') return { kind: 'refused', why: 'This server command was already decided.' };
  if (now - p.createdAt > CARD_TTL_MS) {
    p.status = 'refused';
    p.decidedBy = 'expired';
    save(all);
    return { kind: 'refused', why: 'This card expired (1 hour). Ask /qwen again.' };
  }
  p.decidedBy = label;
  if (!ok) {
    p.status = 'refused';
    save(all);
    return { kind: 'declined', proposal: p };
  }
  p.status = 'running';
  save(all);
  fs.mkdirSync(vmDir('requests'), { recursive: true });
  const request = { id: p.id, command: p.command, chatId: p.chatId, approvedBy: userId, approvedAt: new Date(now).toISOString() };
  const file = vmDir('requests', `${p.id}.json`);
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(request), { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
  return { kind: 'approved', proposal: p };
}

export interface VmResult {
  proposal: VmProposal;
  code: number | null;
  output: string;
  refused?: string;
}

/** Results the host has written since the last look; each is returned once. */
export function takeVmResults(): VmResult[] {
  let names: string[];
  try {
    names = fs.readdirSync(vmDir('results')).filter((n) => /^[0-9a-f]{16}\.json$/.test(n));
  } catch {
    return [];
  }
  const all = load();
  const out: VmResult[] = [];
  for (const name of names) {
    const file = vmDir('results', name);
    try {
      const r = JSON.parse(fs.readFileSync(file, 'utf8')) as { id?: string; code?: number | null; output?: string; refused?: string };
      const p = all[name.slice(0, 16)];
      if (p) {
        p.status = r.refused ? 'refused' : 'done';
        out.push({ proposal: p, code: r.code ?? null, output: String(r.output ?? ''), refused: r.refused });
      }
    } catch {
      // half-written or unreadable: dropped below
    }
    fs.rmSync(file, { force: true });
  }
  if (out.length) save(all);
  return out;
}

export function renderVmResult(r: VmResult): string {
  if (r.refused) return `🖥 The server did not run it: ${r.refused}`;
  const output = r.output.trim() || '(no output)';
  return `🖥 Server command finished (exit ${r.code ?? '?'}):\n\n${output.slice(-3500)}`;
}
