/**
 * Just enough of BOLT11 (Lightning invoices) to check an invoice before anyone pays it: the
 * network, the amount, the payment hash, when it was made and when it expires. The checksum is
 * verified, so a mistyped or altered invoice is refused rather than misread.
 */

const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const GENERATOR = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

function polymod(values: number[]): number {
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= GENERATOR[i];
  }
  return chk >>> 0;
}

function hrpExpand(hrp: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < hrp.length; i++) out.push(hrp.charCodeAt(i) >>> 5);
  out.push(0);
  for (let i = 0; i < hrp.length; i++) out.push(hrp.charCodeAt(i) & 31);
  return out;
}

function wordsToInt(words: number[]): number {
  let n = 0;
  for (const w of words) n = n * 32 + w;
  return n;
}

function wordsToHex(words: number[]): string {
  let bits = 0;
  let value = 0;
  let hex = '';
  for (const w of words) {
    value = (value << 5) | w;
    bits += 5;
    while (bits >= 8) {
      bits -= 8;
      hex += ((value >>> bits) & 0xff).toString(16).padStart(2, '0');
    }
    value &= (1 << bits) - 1;
  }
  return hex;
}

export interface Bolt11 {
  network: 'bitcoin' | 'testnet' | 'signet' | 'regtest';
  /** Whole sats, rounded up (wallets pay sub-sat amounts as the next sat); undefined for an amountless invoice. */
  amountSats?: number;
  paymentHash: string;
  /** Unix seconds. */
  timestamp: number;
  /** Seconds after the timestamp (BOLT11's default is 3600). */
  expirySeconds: number;
  expiresAt: number;
}

const NETWORKS: Record<string, Bolt11['network']> = { bc: 'bitcoin', tb: 'testnet', tbs: 'signet', bcrt: 'regtest' };
// pico-BTC per unit: milli = 1e9, micro = 1e6, nano = 1e3, pico = 1 (1 sat = 1e4 pico-BTC)
const MULTIPLIERS: Record<string, bigint> = { m: 1_000_000_000n, u: 1_000_000n, n: 1_000n, p: 1n };

/** Decodes an invoice, or throws with a plain reason. */
export function decodeBolt11(invoice: string): Bolt11 {
  const raw = invoice.trim().replace(/^lightning:/i, '');
  if (raw !== raw.toLowerCase() && raw !== raw.toUpperCase()) throw new Error('Mixed-case invoice.');
  const text = raw.toLowerCase();
  const sep = text.lastIndexOf('1');
  if (!text.startsWith('ln') || sep < 4 || text.length - sep < 7 + 104 + 6) throw new Error('Not a Lightning invoice.');
  const hrp = text.slice(0, sep);
  const data: number[] = [];
  for (const ch of text.slice(sep + 1)) {
    const v = CHARSET.indexOf(ch);
    if (v === -1) throw new Error('Invalid character in the invoice.');
    data.push(v);
  }
  if (polymod([...hrpExpand(hrp), ...data]) !== 1) throw new Error('The invoice checksum is wrong (mistyped or altered).');
  const words = data.slice(0, -6);

  const m = hrp.match(/^ln(bcrt|tbs|bc|tb)(\d+)?([munp])?$/);
  if (!m) throw new Error('Unknown invoice prefix.');
  const network = NETWORKS[m[1]];
  let amountSats: number | undefined;
  if (m[2]) {
    const units = BigInt(m[2]);
    if (!m[3] && m[2]) {
      amountSats = Number(units * 100_000_000n); // whole BTC
    } else {
      if (m[3] === 'p' && units % 10n !== 0n) throw new Error('Invalid sub-millisat amount.');
      const pico = units * MULTIPLIERS[m[3]];
      const sats = (pico + 9_999n) / 10_000n; // 1 sat = 10,000 pico-BTC; round up
      amountSats = Number(sats);
    }
  }

  const timestamp = wordsToInt(words.slice(0, 7));
  let paymentHash = '';
  let expirySeconds = 3600;
  let i = 7;
  const end = words.length - 104; // the signature
  while (i + 3 <= end) {
    const type = words[i];
    const len = words[i + 1] * 32 + words[i + 2];
    const field = words.slice(i + 3, i + 3 + len);
    if (i + 3 + len > end) throw new Error('Truncated invoice field.');
    if (type === 1 && len === 52) paymentHash = wordsToHex(field).slice(0, 64);
    if (type === 6) expirySeconds = wordsToInt(field);
    i += 3 + len;
  }
  if (!/^[0-9a-f]{64}$/.test(paymentHash)) throw new Error('The invoice has no payment hash.');
  return { network, amountSats, paymentHash, timestamp, expirySeconds, expiresAt: timestamp + expirySeconds };
}
