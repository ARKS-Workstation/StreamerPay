import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

import { fields } from './twitch-app';
import { readSubscription, type EventSubSubscription } from './twitch-helix';

/**
 * Twitch EventSub webhook messages (plan 10.1). Twitch signs each one with the secret we made its
 * subscription with: an HMAC-SHA256 over the message ID, its timestamp and the exact bytes of the
 * body. The signature is checked first, in constant time, and then the timestamp, so a captured
 * message is worth nothing ten minutes later.
 *
 * What a message is, only its body says: Twitch does not sign the header that names its type. And
 * a message is read down to the few fields we act on, so nothing else of it can be kept (10.6).
 */

/** A message sent longer ago than this is a replay, as Twitch advises. */
export const EVENTSUB_TOLERANCE_MS = 10 * 60_000;

/** The event types we subscribe to, each in the version we read. */
export const EVENTSUB_VERSIONS = {
  'stream.online': '1',
  'stream.offline': '1',
  'channel.update': '2',
  'user.authorization.revoke': '1',
} as const;

export interface EventSubHeaders {
  /** `Twitch-Eventsub-Message-Id` */
  id: string | undefined;
  /** `Twitch-Eventsub-Message-Timestamp` */
  timestamp: string | undefined;
  /** `Twitch-Eventsub-Message-Signature` */
  signature: string | undefined;
}

export type EventSubFailure = 'missing_headers' | 'bad_signature' | 'stale_timestamp';

export type EventSubCheck =
  { ok: true; id: string; sentAt: Date } | { ok: false; reason: EventSubFailure };

/** The signature Twitch sends with a message. */
export function eventSubSignature(
  secret: string,
  id: string,
  timestamp: string,
  body: Buffer,
): string {
  const mac = createHmac('sha256', secret).update(id).update(timestamp).update(body);
  return `sha256=${mac.digest('hex')}`;
}

/** Checks a message against the raw bytes received. */
export function verifyEventSub(
  body: Buffer,
  headers: EventSubHeaders,
  secret: string,
  now: Date,
): EventSubCheck {
  const { id, timestamp, signature } = headers;
  if (!id || !timestamp || !signature) return { ok: false, reason: 'missing_headers' };
  const expected = Buffer.from(eventSubSignature(secret, id, timestamp, body));
  const given = Buffer.from(signature);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return { ok: false, reason: 'bad_signature' };
  }
  const sentAt = new Date(timestamp);
  // A time that cannot be read is within ten minutes of nothing: NaN fails the comparison too.
  if (!(Math.abs(now.getTime() - sentAt.getTime()) <= EVENTSUB_TOLERANCE_MS)) {
    return { ok: false, reason: 'stale_timestamp' };
  }
  return { ok: true, id, sentAt };
}

/**
 * A message's ID as the key we store it under: the ID itself, or its hash when it holds anything
 * `provider_events` does not take (Twitch sends base64 IDs, padding included).
 */
export const eventSubMessageKey = (id: string): string =>
  /^[A-Za-z0-9_.:-]{1,128}$/.test(id)
    ? id
    : `sha256:${createHash('sha256').update(id).digest('hex')}`;

/**
 * A fingerprint of what a subscription was made with: its version, where it delivers and the
 * secret it signs with. When it no longer matches ours, the subscription has to be made again.
 */
export const eventSubSettings = (
  secret: string,
  { type, version, callback }: { type: string; version: string; callback: string | null },
): string =>
  createHmac('sha256', secret)
    .update([type, version, callback].join('\n'))
    .digest('hex')
    .slice(0, 16);

/** What happened, in the fields we act on. `at` is when Twitch sent the message. */
export type TwitchEvent = { at: Date } & (
  | { type: 'stream.online'; userId: string; startedAt: Date }
  /** Twitch has named the stream that ended since June 2026. */
  | { type: 'stream.offline'; userId: string; streamId: string | null }
  /** The channel's title and category now, whether it is live or not. */
  | { type: 'channel.update'; userId: string; title: string; categoryId: string | null }
  | { type: 'user.authorization.revoke'; userId: string }
  /** Twitch ended one of our subscriptions; the reason is the status it now has. */
  | { type: 'revocation'; subscriptionId: string; reason: string }
);

export type EventSubMessage =
  /** Twitch checks that we want the subscription: the answer is the challenge itself. */
  | { kind: 'challenge'; challenge: string; subscription: EventSubSubscription }
  | { kind: 'event'; event: TwitchEvent }
  /** A type or a shape we do not act on. */
  | { kind: 'other'; type: string };

const ID = /^[0-9]{1,20}$/;
const id = (value: unknown): string | null =>
  typeof value === 'string' && ID.test(value) ? value : null;

const time = (value: unknown): Date | null => {
  const date = new Date(typeof value === 'string' ? value : Number.NaN);
  return Number.isNaN(date.getTime()) ? null : date;
};

/** An event of `type`, from Twitch's own fields or from those we stored; null if it is not one. */
function readEvent(type: string, value: unknown, at: Date): TwitchEvent | null {
  const raw = fields(value);
  if (type === 'revocation') {
    const { subscription_id: subscriptionId, reason } = raw;
    return typeof subscriptionId === 'string' && typeof reason === 'string'
      ? { type, subscriptionId, reason, at }
      : null;
  }
  const userId = id(type === 'user.authorization.revoke' ? raw.user_id : raw.broadcaster_user_id);
  if (!userId) return null;
  switch (type) {
    case 'stream.online': {
      const startedAt = time(raw.started_at);
      // A rerun or a watch party is not the streamer being live.
      return startedAt && raw.type === 'live' ? { type, userId, startedAt, at } : null;
    }
    case 'stream.offline':
      return { type, userId, streamId: id(raw.id), at };
    case 'channel.update': {
      const title = typeof raw.title === 'string' ? raw.title : '';
      return { type, userId, title, categoryId: id(raw.category_id), at };
    }
    case 'user.authorization.revoke':
      return { type, userId, at };
    default:
      return null;
  }
}

/**
 * What is stored of an event until it has been handled: these fields, under Twitch's own names,
 * and nothing else. A `channel.update` says what is being played, so one that is about another
 * game must never get as far as this (10.6): the api drops it first.
 */
export function storedTwitchEvent(event: TwitchEvent): Record<string, string> {
  const sent = { sent_at: event.at.toISOString() };
  switch (event.type) {
    case 'stream.online':
      return {
        ...sent,
        broadcaster_user_id: event.userId,
        type: 'live',
        started_at: event.startedAt.toISOString(),
      };
    case 'stream.offline':
      return {
        ...sent,
        broadcaster_user_id: event.userId,
        ...(event.streamId ? { id: event.streamId } : {}),
      };
    case 'channel.update':
      return {
        ...sent,
        broadcaster_user_id: event.userId,
        title: event.title,
        category_id: event.categoryId ?? '',
      };
    case 'user.authorization.revoke':
      return { ...sent, user_id: event.userId };
    case 'revocation':
      return { ...sent, subscription_id: event.subscriptionId, reason: event.reason };
  }
}

/** An event as `storedTwitchEvent` stored it; null when it is not one. */
export function readStoredTwitchEvent(type: string, payload: unknown): TwitchEvent | null {
  const at = time(fields(payload).sent_at);
  return at && readEvent(type, payload, at);
}

/** The statuses of a subscription that has not ended. */
const LIVE_STATUSES = new Set(['enabled', 'webhook_callback_verification_pending']);

/** Reads a message whose signature has been checked; null when it is not an EventSub message. */
export function readEventSub(body: Buffer, sentAt: Date): EventSubMessage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString('utf8'));
  } catch {
    return null;
  }
  const { challenge, subscription: named, event } = fields(parsed);
  const subscription = readSubscription(named);
  if (!subscription) return null;
  const { type } = subscription;
  if (typeof challenge === 'string' && challenge !== '') {
    return { kind: 'challenge', challenge, subscription };
  }
  // A revocation carries no event: only the subscription, and the status that ended it.
  if (event === undefined && !LIVE_STATUSES.has(subscription.status)) {
    const reason = /^[a-z_]{1,64}$/.test(subscription.status) ? subscription.status : 'unknown';
    return {
      kind: 'event',
      event: { type: 'revocation', subscriptionId: subscription.id, reason, at: sentAt },
    };
  }
  const read = Object.hasOwn(EVENTSUB_VERSIONS, type) ? readEvent(type, event, sentAt) : null;
  return read ? { kind: 'event', event: read } : { kind: 'other', type };
}

/**
 * Whether a revocation is final (plan 10.1, "recreate where allowed"): the account, or its
 * permission, is gone, and only its owner can bring it back. After any other reason, above all our
 * own server not answering for a while, the subscription may be made again.
 */
export const isFinalRevocation = (reason: string): boolean =>
  reason === 'user_removed' || reason === 'authorization_revoked';

/** Where Twitch delivers: it takes only https on port 443, so null for any other origin. */
export function eventSubCallback(publicOrigin: string): string | null {
  const url = new URL(publicOrigin);
  return url.protocol === 'https:' && url.port === '' ? `${url.origin}/webhooks/twitch` : null;
}
