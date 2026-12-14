import { describe, expect, it } from 'vitest';
import { signWebhook, verifyWebhookSignature } from '../../src/modules/events/webhook-signature';

const secret = 'change-me-webhook-secret';
const body = '{"eventId":"evt_1","type":"resource.updated"}';
const now = 1_800_000_000;

const check = (over: Partial<Parameters<typeof verifyWebhookSignature>[0]> = {}) =>
  verifyWebhookSignature({
    secret,
    rawBody: Buffer.from(body),
    timestampHeader: String(now),
    signatureHeader: signWebhook(secret, now, body),
    nowSeconds: now,
    toleranceSeconds: 300,
    ...over,
  });

describe('verifyWebhookSignature', () => {
  it('accepts the simulator scheme: v1= hex HMAC-SHA256 of "{timestamp}.{raw body}"', () => {
    expect(check()).toEqual({ ok: true });
  });

  it('matches a signature computed independently with node:crypto (the exact sim algorithm)', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createHmac } = require('node:crypto');
    const sig = `v1=${createHmac('sha256', secret).update(`${now}.${body}`).digest('hex')}`;
    expect(check({ signatureHeader: sig })).toEqual({ ok: true });
  });

  it('rejects a body changed by even one byte', () => {
    expect(check({ rawBody: Buffer.from(body.replace('updated', 'deleted')) })).toEqual({ ok: false, reason: 'bad-signature' });
  });

  it('rejects the wrong secret', () => {
    expect(check({ signatureHeader: signWebhook('other-secret', now, body) })).toEqual({ ok: false, reason: 'bad-signature' });
  });

  it('rejects a replay: valid signature, timestamp too old (or too far ahead)', () => {
    expect(check({ nowSeconds: now + 301 })).toEqual({ ok: false, reason: 'stale-timestamp' });
    expect(check({ nowSeconds: now - 301 })).toEqual({ ok: false, reason: 'stale-timestamp' });
    expect(check({ nowSeconds: now + 299 })).toEqual({ ok: true });
  });

  it('rejects a signature made for another timestamp', () => {
    expect(check({ timestampHeader: String(now + 1) })).toEqual({ ok: false, reason: 'bad-signature' });
  });

  it('rejects missing headers, non-numeric timestamps and garbage signatures without throwing', () => {
    expect(check({ signatureHeader: undefined })).toEqual({ ok: false, reason: 'missing-headers' });
    expect(check({ timestampHeader: undefined })).toEqual({ ok: false, reason: 'missing-headers' });
    expect(check({ timestampHeader: '12abc' })).toEqual({ ok: false, reason: 'bad-timestamp' });
    expect(check({ signatureHeader: 'v1=zz' })).toEqual({ ok: false, reason: 'bad-signature' });
    expect(check({ signatureHeader: 'v0=' + 'a'.repeat(64) })).toEqual({ ok: false, reason: 'bad-signature' });
  });

  it('accepts any of several signatures (secret rotation)', () => {
    const header = `${signWebhook('old-secret', now, body)}, ${signWebhook(secret, now, body)}`;
    expect(check({ signatureHeader: header })).toEqual({ ok: true });
  });
});
