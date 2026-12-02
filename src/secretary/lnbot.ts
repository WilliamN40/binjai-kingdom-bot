/**
 * A small client for ln.bot, the hosted Lightning wallet the owner may fund for paying
 * Sats4AI phone calls (https://ln.bot/docs/api.md). Only what payments.ts needs: the balance,
 * a price check of an invoice, paying one BOLT11 invoice and reading a payment back.
 *
 * The key (LNBOT_API_KEY, best a wallet key "wk_...", which reaches one wallet only) lives in
 * the host .env. It is stripped from every subprocess (agent.ts) and never logged.
 * Nothing here decides whether to pay. payments.ts enforces approval for an invoice or series.
 */

export type FetchLike = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}>;

export interface LnbotBalance {
  balance: number;
  onHold: number;
  available: number;
}

export interface LnbotQuote {
  amount: number;
  /** Network fee estimate + service fee + amount, as ln.bot prices it. */
  total?: number;
  networkFeeEstimate?: number;
  serviceFee?: number;
  maxFee?: number | null;
}

export interface LnbotPayment {
  number: number;
  status: 'pending' | 'processing' | 'settled' | 'failed' | string;
  amount: number;
  actualFee?: number | null;
  serviceFee?: number | null;
  preimage?: string | null;
  failureReason?: string | null;
}

export class LnbotError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export interface LnbotOptions {
  apiKey: string;
  walletId?: string;
  baseUrl?: string;
  fetch?: FetchLike;
  timeoutMs?: number;
}

export class LnbotClient {
  private readonly base: string;
  private readonly wallet: string;
  private readonly doFetch: FetchLike;

  constructor(private readonly options: LnbotOptions) {
    if (!/^(wk|uk)_[A-Za-z0-9_-]{8,}$/.test(options.apiKey)) throw new Error('LNBOT_API_KEY must be an ln.bot key (wk_... or uk_...).');
    this.base = (options.baseUrl ?? 'https://api.ln.bot').replace(/\/+$/, '');
    this.wallet = encodeURIComponent(options.walletId || 'current');
    this.doFetch = options.fetch ?? (globalThis.fetch as unknown as FetchLike);
  }

  private async call<T>(method: 'GET' | 'POST', route: string, body?: unknown): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.options.timeoutMs ?? 30_000);
    try {
      const res = await this.doFetch(`${this.base}/v1/wallets/${this.wallet}${route}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.options.apiKey}`,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await res.text();
      let parsed: unknown;
      try {
        parsed = text ? JSON.parse(text) : undefined;
      } catch {
        parsed = undefined;
      }
      if (!res.ok) {
        const reason = (parsed as { error?: string } | undefined)?.error ?? (res.status === 401 ? 'the ln.bot key was refused' : `HTTP ${res.status}`);
        throw new LnbotError(`ln.bot: ${reason}`, res.status);
      }
      return parsed as T;
    } finally {
      clearTimeout(timer);
    }
  }

  async balance(): Promise<LnbotBalance> {
    const w = await this.call<LnbotBalance>('GET', '');
    return { balance: Number(w.balance) || 0, onHold: Number(w.onHold) || 0, available: Number(w.available) || 0 };
  }

  /** Prices paying `invoice` without paying it. */
  async quote(invoice: string): Promise<LnbotQuote> {
    return this.call<LnbotQuote>('GET', `/payments/resolve?target=${encodeURIComponent(invoice)}`);
  }

  /**
   * Pays one BOLT11 invoice. `idempotencyKey` makes a retry return the first payment instead of
   * paying again. The answer may still be pending; read it back with payment().
   */
  async pay(invoice: string, maxFee: number, idempotencyKey: string, reference: string): Promise<LnbotPayment> {
    if (!/^ln(bc|tb|bcrt|tbs)\d/i.test(invoice)) throw new Error('Only a BOLT11 invoice can be paid (never an address or LNURL).');
    return this.call<LnbotPayment>('POST', '/payments', { target: invoice, maxFee, idempotencyKey, reference });
  }

  async payment(number: number): Promise<LnbotPayment> {
    return this.call<LnbotPayment>('GET', `/payments/${number}`);
  }
}
