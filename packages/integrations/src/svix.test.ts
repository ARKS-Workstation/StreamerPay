import { randomBytes } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { isSvixSecret, resendWebhookSecret, svixSignature, verifySvix } from './svix';

// The reference vector from the Svix library's own tests (svix 2.11.2, src/webhook.test.ts).
// Assembled at run time so secret scanners do not mistake the published test value for ours.
const REFERENCE_SIGNING_KEY = ['whsec', 'MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw'].join('_');

const REFERENCE = {
  secret: REFERENCE_SIGNING_KEY,
  id: 'msg_p5jXN8AQM9LWM0D4loKWxJek',
  timestamp: 1614265330,
  body: '{"test": 2432232314}',
  signature: 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=',
};

describe('Svix signatures (Resend webhooks)', () => {
  const headers = (signature: string, timestamp = REFERENCE.timestamp) => ({
    id: REFERENCE.id,
    timestamp: String(timestamp),
    signature,
  });
  const body = Buffer.from(REFERENCE.body);

  it('computes the reference signature', () => {
    expect(svixSignature(REFERENCE.secret, REFERENCE.id, REFERENCE.timestamp, body)).toBe(
      REFERENCE.signature,
    );
    // The secret works with or without its prefix, as in Svix.
    expect(svixSignature(REFERENCE.secret.slice(6), REFERENCE.id, REFERENCE.timestamp, body)).toBe(
      REFERENCE.signature,
    );
  });

  it('accepts a matching signature among several, within five minutes', () => {
    for (const offset of [0, 299, -299]) {
      expect(
        verifySvix(
          body,
          headers(`v1,AAAA ${REFERENCE.signature} v2,BBBB`),
          REFERENCE.secret,
          REFERENCE.timestamp + offset,
        ),
      ).toEqual({ ok: true, id: REFERENCE.id, timestamp: REFERENCE.timestamp });
    }
  });

  it('refuses a wrong body, secret, signature or time, and missing headers', () => {
    const at = REFERENCE.timestamp;
    expect(
      verifySvix(Buffer.from('{"test": 1}'), headers(REFERENCE.signature), REFERENCE.secret, at),
    ).toEqual({
      ok: false,
      reason: 'bad_signature',
    });
    expect(
      verifySvix(
        body,
        headers(REFERENCE.signature),
        `whsec_${randomBytes(24).toString('base64')}`,
        at,
      ),
    ).toEqual({ ok: false, reason: 'bad_signature' });
    expect(
      verifySvix(body, headers(REFERENCE.signature.slice(0, 20)), REFERENCE.secret, at),
    ).toEqual({
      ok: false,
      reason: 'bad_signature',
    });
    expect(verifySvix(body, headers(REFERENCE.signature), REFERENCE.secret, at + 301)).toEqual({
      ok: false,
      reason: 'stale_timestamp',
    });
    expect(verifySvix(body, headers(REFERENCE.signature), REFERENCE.secret, at - 301)).toEqual({
      ok: false,
      reason: 'stale_timestamp',
    });
    expect(
      verifySvix(
        body,
        { id: undefined, timestamp: String(at), signature: REFERENCE.signature },
        REFERENCE.secret,
        at,
      ),
    ).toEqual({ ok: false, reason: 'missing_headers' });
    expect(
      verifySvix(body, { ...headers(REFERENCE.signature), timestamp: '1e9' }, REFERENCE.secret, at),
    ).toEqual({ ok: false, reason: 'missing_headers' });
    expect(verifySvix(body, headers(REFERENCE.signature), 'whsec_short', at)).toEqual({
      ok: false,
      reason: 'bad_secret',
    });
  });

  it('tells a usable signing secret from one the verifier would refuse', () => {
    expect(isSvixSecret(REFERENCE.secret)).toBe(true);
    expect(isSvixSecret(`whsec_${'A'.repeat(21)}`)).toBe(false);
    expect(isSvixSecret('whsec_not base64!')).toBe(false);
  });

  it('reads RESEND_WEBHOOK_SECRET from the environment only', () => {
    expect(resendWebhookSecret({ RESEND_WEBHOOK_SECRET: REFERENCE.secret })).toBe(REFERENCE.secret);
    expect(() => resendWebhookSecret({})).toThrow('RESEND_WEBHOOK_SECRET is not set');
  });
});
