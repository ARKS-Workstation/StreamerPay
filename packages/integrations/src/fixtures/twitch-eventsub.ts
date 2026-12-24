import { randomBytes } from 'node:crypto';

import { eventSubSignature } from '../twitch-eventsub';

/**
 * EventSub messages, field for field as Twitch's reference documents them, for tests only. They
 * hold no real account, and are signed at run time as Twitch signs them.
 */

export const EVENTSUB_CALLBACK = 'https://streamerpay.example/webhooks/twitch';

/** Not a credential: it signs only these fixtures. */
export const EVENTSUB_FIXTURE_SECRET = 'fixture-eventsub-secret-for-tests-only';

/** The streamer the fixtures are about. */
export const FIXTURE_CHANNEL = {
  id: '141981764',
  login: 'mossyrook',
  name: 'MossyRook',
} as const;

const VERSIONS: Record<string, string> = { 'channel.update': '2' };

interface SubscriptionFields {
  id?: string;
  status?: string;
  condition?: Record<string, string>;
}

const subscription = (type: string, given: SubscriptionFields = {}) => ({
  id: given.id ?? 'f1c2a387-161a-49f9-a165-0f21d7a4e1c4',
  status: given.status ?? 'enabled',
  type,
  version: VERSIONS[type] ?? '1',
  condition: given.condition ?? { broadcaster_user_id: FIXTURE_CHANNEL.id },
  transport: { method: 'webhook', callback: EVENTSUB_CALLBACK },
  created_at: '2026-12-10T10:11:12.634234626Z',
  cost: 0,
});

const broadcaster = (userId: string = FIXTURE_CHANNEL.id) => ({
  broadcaster_user_id: userId,
  broadcaster_user_login: FIXTURE_CHANNEL.login,
  broadcaster_user_name: FIXTURE_CHANNEL.name,
});

const forUser = (userId: string | undefined) => ({
  condition: { broadcaster_user_id: userId ?? FIXTURE_CHANNEL.id },
});

/** The bodies Twitch posts. */
export const EVENTSUB = {
  /** `webhook_callback_verification`: sent once, when a subscription is made. */
  challenge: (type: string, given: SubscriptionFields & { challenge?: string } = {}) => ({
    challenge: given.challenge ?? 'pogchamp-kappa-360noscope-vohiyo',
    subscription: subscription(type, {
      ...given,
      status: 'webhook_callback_verification_pending',
    }),
  }),
  /** `revocation`: the status says why. */
  revocation: (type: string, status: string, given: SubscriptionFields = {}) => ({
    subscription: subscription(type, { ...given, status }),
  }),
  streamOnline: (
    given: { userId?: string; streamId?: string; startedAt?: string; type?: string } = {},
  ) => ({
    subscription: subscription('stream.online', forUser(given.userId)),
    event: {
      id: given.streamId ?? '40952121085',
      ...broadcaster(given.userId),
      type: given.type ?? 'live',
      started_at: given.startedAt ?? '2026-12-24T18:04:21.123456789Z',
    },
  }),
  /** `streamId: null` leaves the ID out, as Twitch did before June 2026. */
  streamOffline: (given: { userId?: string; streamId?: string | null } = {}) => ({
    subscription: subscription('stream.offline', forUser(given.userId)),
    event: {
      ...(given.streamId === null ? {} : { id: given.streamId ?? '40952121085' }),
      ...broadcaster(given.userId),
    },
  }),
  channelUpdate: (
    given: { userId?: string; title?: string; categoryId?: string; categoryName?: string } = {},
  ) => ({
    subscription: subscription('channel.update', forUser(given.userId)),
    event: {
      ...broadcaster(given.userId),
      title: given.title ?? 'Night one, lights off',
      language: 'en',
      category_id: given.categoryId ?? '900001',
      category_name: given.categoryName ?? 'Horror game',
      content_classification_labels: ['MatureGame'],
    },
  }),
  /** The user disconnected our application, or their account is gone (then without a login). */
  authorizationRevoke: (given: { userId?: string; gone?: boolean } = {}) => ({
    subscription: subscription('user.authorization.revoke', {
      condition: { client_id: 'clientid123456' },
    }),
    event: {
      client_id: 'clientid123456',
      user_id: given.userId ?? FIXTURE_CHANNEL.id,
      user_login: given.gone ? null : FIXTURE_CHANNEL.login,
      user_name: given.gone ? null : FIXTURE_CHANNEL.name,
    },
  }),
};

export interface SignedMessage {
  id: string;
  headers: Record<string, string>;
  body: string;
}

/** Twitch's `Twitch-Eventsub-Message-Type` for a body. */
const messageType = (body: object): string =>
  'challenge' in body
    ? 'webhook_callback_verification'
    : 'event' in body
      ? 'notification'
      : 'revocation';

/** A message as Twitch posts it: its headers, a base64 ID among them, and the signature. */
export function signedEventSub(
  body: object,
  sentAt: Date,
  given: { id?: string; secret?: string; timestamp?: string; signature?: string } = {},
): SignedMessage {
  const text = JSON.stringify(body);
  const messageId = given.id ?? randomBytes(32).toString('base64url') + '=';
  // Twitch writes nanoseconds.
  const timestamp = given.timestamp ?? sentAt.toISOString().replace('Z', '123456Z');
  return {
    id: messageId,
    headers: {
      'content-type': 'application/json',
      'twitch-eventsub-message-id': messageId,
      'twitch-eventsub-message-retry': '0',
      'twitch-eventsub-message-type': messageType(body),
      'twitch-eventsub-message-signature':
        given.signature ??
        eventSubSignature(
          given.secret ?? EVENTSUB_FIXTURE_SECRET,
          messageId,
          timestamp,
          Buffer.from(text),
        ),
      'twitch-eventsub-message-timestamp': timestamp,
    },
    body: text,
  };
}
