import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Svix webhook signatures, which Resend uses (plan 3.3), checked without the Svix library: an
 * HMAC-SHA256, keyed with the base64 secret after its `whsec_` prefix, over
 * `<svix-id>.<svix-timestamp>.<raw body>`, sent as a space-separated list of `v1,<base64>`
 * signatures (more than one while a secret rotates). A timestamp more than five minutes from now
 * is refused, so a captured request cannot be replayed later.
 */

export const SVIX_TOLERANCE_SECONDS = 300;

export interface SvixHeaders {
  id: string | undefined;
  timestamp: string | undefined;
  signature: string | undefined;
}

export type SvixFailure = 'missing_headers' | 'stale_timestamp' | 'bad_signature' | 'bad_secret';

export type SvixResult =
  { ok: true; id: string; timestamp: number } | { ok: false; reason: SvixFailure };

function secretKey(secret: string): Buffer | null {
  const encoded = secret.startsWith('whsec_') ? secret.slice('whsec_'.length) : secret;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return null;
  const key = Buffer.from(encoded, 'base64');
  return key.length >= 16 ? key : null;
}

/** The `v1,<base64>` signature for a message, as Svix computes it. */
export function svixSignature(secret: string, id: string, timestamp: number, body: Buffer): string {
  const key = secretKey(secret);
  if (!key) throw new Error('not a Svix signing secret');
  const mac = createHmac('sha256', key).update(`${id}.${timestamp}.`).update(body).digest('base64');
  return `v1,${mac}`;
}

/** Checks a Svix-signed request against the raw bytes received. */
export function verifySvix(
  body: Buffer,
  headers: SvixHeaders,
  secret: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): SvixResult {
  const { id, timestamp, signature } = headers;
  if (!id || !timestamp || !signature || !/^\d{1,12}$/.test(timestamp)) {
    return { ok: false, reason: 'missing_headers' };
  }
  const sentAt = Number(timestamp);
  if (Math.abs(nowSeconds - sentAt) > SVIX_TOLERANCE_SECONDS) {
    return { ok: false, reason: 'stale_timestamp' };
  }
  if (!secretKey(secret)) return { ok: false, reason: 'bad_secret' };
  const expected = Buffer.from(svixSignature(secret, id, sentAt, body));
  const matches = signature.split(' ').some((candidate) => {
    const given = Buffer.from(candidate);
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
  return matches ? { ok: true, id, timestamp: sentAt } : { ok: false, reason: 'bad_signature' };
}

/** True for a secret verifySvix can use: `whsec_` and at least 16 bytes of base64. */
export function isSvixSecret(secret: string): boolean {
  return secretKey(secret) !== null;
}

/** RESEND_WEBHOOK_SECRET, from the environment only. */
export function resendWebhookSecret(env: NodeJS.ProcessEnv = process.env): string {
  const secret = env.RESEND_WEBHOOK_SECRET;
  if (!secret || !secretKey(secret)) throw new Error('RESEND_WEBHOOK_SECRET is not set');
  return secret;
}
