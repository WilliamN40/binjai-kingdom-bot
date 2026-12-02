/**
 * The bot's own client for Sats4AI (https://sats4ai.com), used only for paying calls: asking for
 * an invoice, checking whether it was paid, and the L402 side (the free price quote and the
 * Authorization header). The call itself is placed by the secretary through the group's
 * sats4ai MCP server, with the paymentId this flow returns.
 *
 * Two ways Sats4AI is paid:
 *  - MCP flow: create_payment gives { paymentId, lightningInvoice, amountSats }; once that
 *    invoice is paid (by anyone, from any wallet), the paymentId buys exactly one tool call.
 *    This is the flow used, because a person can also pay it from their phone (the QR fallback).
 *  - L402: POST to an /api/l402/... endpoint without Authorization answers 402 with
 *    WWW-Authenticate: L402 macaroon="...", invoice="..."; after paying, the same request with
 *    "Authorization: L402 <macaroon>:<preimage>" goes through. The macaroon carries caveats such
 *    as the phone number and minutes, so a token only buys that call. Here: quote + header only.
 */
import { decodeBolt11 } from './bolt11.js';
import type { FetchLike } from './lnbot.js';

export interface Sats4aiOptions {
  baseUrl?: string;
  fetch?: FetchLike;
  timeoutMs?: number;
}

export interface Sats4aiInvoice {
  paymentId: string;
  invoice: string;
  amountSats: number;
  /** ms since epoch */
  expiresAt: number;
}

export interface Sats4aiStatus {
  paid: boolean;
  used: boolean;
  state: string;
}

export interface L402Challenge {
  macaroon: string;
  invoice: string;
}

/** Parses `WWW-Authenticate: L402 macaroon="...", invoice="..."` (LSAT is the old name). */
export function parseL402Challenge(header: string | null | undefined): L402Challenge | undefined {
  if (!header) return undefined;
  const scheme = header.match(/\b(?:L402|LSAT)\s+(.*)$/is);
  if (!scheme) return undefined;
  const params: Record<string, string> = {};
  for (const m of scheme[1].matchAll(/(\w+)="([^"]*)"/g)) params[m[1].toLowerCase()] ??= m[2];
  if (!params.macaroon || !params.invoice) return undefined;
  return { macaroon: params.macaroon, invoice: params.invoice };
}

/** The header that redeems a paid L402 challenge. */
export function l402Authorization(macaroon: string, preimageHex: string): string {
  if (!/^[0-9a-f]{64}$/i.test(preimageHex)) throw new Error('A payment preimage is 64 hex characters.');
  return `L402 ${macaroon}:${preimageHex.toLowerCase()}`;
}

export class Sats4aiClient {
  private readonly base: string;
  private readonly doFetch: FetchLike;

  constructor(private readonly options: Sats4aiOptions = {}) {
    this.base = (options.baseUrl ?? 'https://sats4ai.com').replace(/\/+$/, '');
    this.doFetch = options.fetch ?? (globalThis.fetch as unknown as FetchLike);
  }

  private async rpc(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.options.timeoutMs ?? 30_000);
    try {
      const res = await this.doFetch(`${this.base}/api/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method: 'tools/call', params: { name, arguments: args } }),
        signal: controller.signal,
      });
      const body = await res.text();
      if (!res.ok) throw new Error(`Sats4AI answered HTTP ${res.status}.`);
      // Plain JSON, or a one-event SSE stream ("data: {...}").
      const json = body.trimStart().startsWith('{') ? body : (body.split('\n').find((l) => l.startsWith('data:')) ?? '').slice(5);
      const envelope = JSON.parse(json) as { result?: { content?: { text?: string }[]; isError?: boolean }; error?: { message?: string } };
      if (envelope.error) throw new Error(`Sats4AI: ${envelope.error.message ?? 'error'}`);
      const text = envelope.result?.content?.[0]?.text ?? '';
      let inner: Record<string, unknown>;
      try {
        inner = JSON.parse(text) as Record<string, unknown>;
      } catch {
        throw new Error(`Sats4AI: ${text.slice(0, 300) || 'empty answer'}`);
      }
      if (envelope.result?.isError || inner.success === false) {
        throw new Error(`Sats4AI: ${String(inner.error ?? inner.message ?? text).slice(0, 300)}`);
      }
      return inner;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Asks for an invoice for one call; checks that the invoice really asks for the quoted amount. */
  async createPayment(toolName: string, phoneNumber: string, durationMinutes?: number): Promise<Sats4aiInvoice> {
    const r = await this.rpc('create_payment', {
      toolName,
      phoneNumber,
      ...(durationMinutes === undefined ? {} : { durationMinutes }),
    });
    const paymentId = String(r.paymentId ?? '');
    const invoice = String(r.lightningInvoice ?? '');
    const amountSats = Number(r.amountSats);
    if (!/^[0-9a-f]{16,128}$/i.test(paymentId) || !invoice || !Number.isInteger(amountSats) || amountSats <= 0) {
      throw new Error('Sats4AI gave an incomplete payment request.');
    }
    const decoded = decodeBolt11(invoice);
    if (decoded.network !== 'bitcoin') throw new Error('Sats4AI gave an invoice for the wrong network.');
    if (decoded.amountSats !== amountSats) {
      throw new Error(`The invoice asks for ${decoded.amountSats ?? 'no fixed amount of'} sats but Sats4AI quoted ${amountSats}; not used.`);
    }
    const quotedExpiry = Date.parse(String(r.expiresAt ?? ''));
    const expiresAt = Math.min(Number.isFinite(quotedExpiry) ? quotedExpiry : Infinity, decoded.expiresAt * 1000);
    return { paymentId, invoice, amountSats, expiresAt };
  }

  async paymentStatus(paymentId: string): Promise<Sats4aiStatus> {
    const r = await this.rpc('check_payment_status', { paymentId });
    return { paid: r.paid === true, used: r.serviceUsed === true, state: String(r.state ?? (r.paid ? 'paid' : 'unpaid')) };
  }

  /**
   * L402 price check: POSTs `body` to an L402 endpoint without Authorization, expecting 402 and
   * a challenge. Nothing is paid. Returns the challenge and the invoice's amount.
   */
  async l402Quote(route: string, body: Record<string, unknown>): Promise<L402Challenge & { amountSats: number; expiresAt: number }> {
    if (!/^\/api\/l402\/[\w/-]+$/.test(route)) throw new Error('Not an L402 route.');
    const res = await this.doFetch(`${this.base}${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    await res.text();
    if (res.status !== 402) throw new Error(`Expected a 402 price quote, got HTTP ${res.status}.`);
    const challenge = parseL402Challenge(res.headers.get('www-authenticate'));
    if (!challenge) throw new Error('The 402 answer had no L402 challenge.');
    const decoded = decodeBolt11(challenge.invoice);
    if (decoded.amountSats === undefined) throw new Error('The L402 invoice has no amount.');
    return { ...challenge, amountSats: decoded.amountSats, expiresAt: decoded.expiresAt * 1000 };
  }
}
