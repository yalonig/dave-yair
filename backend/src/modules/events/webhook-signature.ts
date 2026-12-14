import { createHmac, timingSafeEqual } from 'node:crypto';

export type SignatureCheck =
  | { ok: true }
  | { ok: false; reason: 'missing-headers' | 'bad-timestamp' | 'stale-timestamp' | 'bad-signature' };

/**
 * Verifies `x-sim-signature`: "v1=" + hex HMAC-SHA256 of "{timestamp}.{raw body}",
 * keyed with the shared secret.
 *
 *  - computed over the raw bytes received, never a re-serialised JSON
 *  - compared in constant time, so the comparison leaks nothing about the secret
 *  - the timestamp is signed too, and must be recent: a captured request
 *    cannot be replayed later (it also bounds how long dedupe must remember)
 *  - several comma-separated signatures are accepted, so the secret can be
 *    rotated without dropping events
 */
export function verifyWebhookSignature(input: {
  secret: string;
  rawBody: Buffer;
  timestampHeader: string | undefined;
  signatureHeader: string | undefined;
  nowSeconds: number;
  toleranceSeconds: number;
}): SignatureCheck {
  const { timestampHeader, signatureHeader } = input;
  if (!timestampHeader || !signatureHeader) return { ok: false, reason: 'missing-headers' };
  if (!/^\d+$/.test(timestampHeader)) return { ok: false, reason: 'bad-timestamp' };
  if (Math.abs(input.nowSeconds - Number(timestampHeader)) > input.toleranceSeconds) return { ok: false, reason: 'stale-timestamp' };

  const expected = createHmac('sha256', input.secret)
    .update(`${timestampHeader}.`)
    .update(input.rawBody)
    .digest();
  const candidates = signatureHeader
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.startsWith('v1='))
    .map((s) => s.slice(3));
  for (const hex of candidates) {
    if (!/^[0-9a-f]{64}$/i.test(hex)) continue;
    if (timingSafeEqual(Buffer.from(hex, 'hex'), expected)) return { ok: true };
  }
  return { ok: false, reason: 'bad-signature' };
}

/** Signs a body the way the simulator does. Used by tests. */
export function signWebhook(secret: string, timestamp: number, rawBody: string): string {
  return `v1=${createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex')}`;
}
