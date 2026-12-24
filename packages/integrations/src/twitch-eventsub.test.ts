import { describe, expect, it } from 'vitest';

import {
  EVENTSUB,
  EVENTSUB_CALLBACK,
  EVENTSUB_FIXTURE_SECRET as SECRET,
  FIXTURE_CHANNEL,
  signedEventSub,
  type SignedMessage,
} from './fixtures/twitch-eventsub';
import {
  eventSubCallback,
  eventSubMessageKey,
  eventSubSettings,
  eventSubSignature,
  isFinalRevocation,
  readEventSub,
  readStoredTwitchEvent,
  storedTwitchEvent,
  verifyEventSub,
  type TwitchEvent,
} from './twitch-eventsub';

const NOW = new Date('2026-12-24T18:05:00.000Z');

const headersOf = ({ headers }: SignedMessage) => ({
  id: headers['twitch-eventsub-message-id'],
  timestamp: headers['twitch-eventsub-message-timestamp'],
  signature: headers['twitch-eventsub-message-signature'],
});

const check = (message: SignedMessage, now = NOW, secret = SECRET) =>
  verifyEventSub(Buffer.from(message.body), headersOf(message), secret, now);

const read = (body: unknown) => readEventSub(Buffer.from(JSON.stringify(body)), NOW);

describe('EventSub signatures (plan 10.1)', () => {
  it('signs the ID, the timestamp and the body, in that order, as Twitch documents', () => {
    // HMAC-SHA256 of "message-id" + "2026-12-24T18:05:00Z" + "{}", computed with openssl.
    expect(
      eventSubSignature(
        '0123456789abcdef',
        'message-id',
        '2026-12-24T18:05:00Z',
        Buffer.from('{}'),
      ),
    ).toBe('sha256=b398206803ee3aa8aa02fff91b4970d1344f8c30f59d3fa7338a1fee2eef2aa2');
  });

  it('accepts a signed message up to ten minutes from now, and no later', () => {
    const minutes = (n: number) => new Date(NOW.getTime() + n * 60_000);
    const message = signedEventSub(EVENTSUB.streamOnline(), NOW);
    for (const at of [NOW, minutes(9.99), minutes(-9.99)]) {
      expect(check(message, at)).toEqual({
        ok: true,
        id: message.id,
        sentAt: expect.any(Date) as Date,
      });
    }
    for (const at of [minutes(10.1), minutes(-10.1), minutes(60 * 24)]) {
      expect(check(message, at)).toEqual({ ok: false, reason: 'stale_timestamp' });
    }
    // Nanoseconds are read, as Twitch sends them.
    expect(check(message)).toMatchObject({ sentAt: NOW });
  });

  it('refuses another secret, a changed body, ID or time, and a cut or missing signature', () => {
    const message = signedEventSub(EVENTSUB.streamOnline(), NOW);
    const bad = { ok: false, reason: 'bad_signature' };
    expect(check(message, NOW, `${SECRET}!`)).toEqual(bad);
    expect(check({ ...message, body: message.body.replace('live', 'five') })).toEqual(bad);
    const headers = headersOf(message);
    const against = (changed: Partial<typeof headers>) =>
      verifyEventSub(Buffer.from(message.body), { ...headers, ...changed }, SECRET, NOW);
    expect(against({ id: `${message.id}x` })).toEqual(bad);
    // An old message sent again under a new time: the time is signed too.
    expect(against({ timestamp: '2026-12-24T18:05:01Z' })).toEqual(bad);
    expect(against({ signature: headers.signature?.slice(0, -1) })).toEqual(bad);
    expect(against({ signature: headers.signature?.replace('sha256=', 'sha1=') })).toEqual(bad);
    expect(against({ signature: 'sha256=' })).toEqual(bad);
    for (const missing of ['id', 'timestamp', 'signature'] as const) {
      expect(against({ [missing]: undefined })).toEqual({ ok: false, reason: 'missing_headers' });
      expect(against({ [missing]: '' })).toEqual({ ok: false, reason: 'missing_headers' });
    }
    // Signed, but with a time nobody can read.
    const unread = signedEventSub(EVENTSUB.streamOnline(), NOW, { timestamp: 'yesterday' });
    expect(check(unread)).toEqual({ ok: false, reason: 'stale_timestamp' });
  });

  it('keeps a message ID as it is, and hashes one our table would refuse', () => {
    expect(eventSubMessageKey('befa7b53-d79d-478f-86b9-120f112b044e')).toBe(
      'befa7b53-d79d-478f-86b9-120f112b044e',
    );
    const base64 = 'b7ZqN7C4T8TBl3KWRLoA7C6bga3kf3-djGmleq6AnTw=';
    expect(eventSubMessageKey(base64)).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(eventSubMessageKey(base64)).toBe(eventSubMessageKey(base64));
    expect(eventSubMessageKey(`${base64}=`)).not.toBe(eventSubMessageKey(base64));
    expect(eventSubMessageKey('x'.repeat(129))).toMatch(/^sha256:/);
  });

  it('delivers to our callback only where Twitch can reach it: https on port 443', () => {
    expect(eventSubCallback('https://streamerpay.example')).toBe(EVENTSUB_CALLBACK);
    for (const origin of ['http://localhost:3000', 'https://streamerpay.example:8443']) {
      expect(eventSubCallback(origin)).toBeNull();
    }
  });

  it('tells a subscription made with another secret, version or address from ours', () => {
    const ours = { type: 'channel.update', version: '2', callback: EVENTSUB_CALLBACK };
    const now = eventSubSettings(SECRET, ours);
    expect(now).toMatch(/^[0-9a-f]{16}$/);
    expect(eventSubSettings(SECRET, { ...ours })).toBe(now);
    for (const other of [
      eventSubSettings(`${SECRET}2`, ours),
      eventSubSettings(SECRET, { ...ours, version: '3' }),
      eventSubSettings(SECRET, { ...ours, type: 'stream.online' }),
      eventSubSettings(SECRET, { ...ours, callback: 'https://other.example/webhooks/twitch' }),
      eventSubSettings(SECRET, { ...ours, callback: null }),
    ]) {
      expect(other).not.toBe(now);
    }
  });
});

describe('reading EventSub messages (plan 10.1, 10.6)', () => {
  it('reads what each body is, whatever its unsigned type header says', () => {
    expect(read(EVENTSUB.challenge('stream.online', { id: 'sub-1' }))).toMatchObject({
      kind: 'challenge',
      challenge: 'pogchamp-kappa-360noscope-vohiyo',
      subscription: {
        id: 'sub-1',
        type: 'stream.online',
        version: '1',
        condition: { broadcaster_user_id: FIXTURE_CHANNEL.id },
        callback: EVENTSUB_CALLBACK,
      },
    });
    const event = (body: unknown) => {
      const message = read(body);
      return message?.kind === 'event' ? message.event : message;
    };
    expect(event(EVENTSUB.streamOnline())).toEqual({
      type: 'stream.online',
      userId: FIXTURE_CHANNEL.id,
      startedAt: new Date('2026-12-24T18:04:21.123Z'),
      at: NOW,
    });
    expect(event(EVENTSUB.streamOffline())).toEqual({
      type: 'stream.offline',
      userId: FIXTURE_CHANNEL.id,
      streamId: '40952121085',
      at: NOW,
    });
    expect(event(EVENTSUB.streamOffline({ streamId: null }))).toMatchObject({ streamId: null });
    expect(event(EVENTSUB.channelUpdate())).toEqual({
      type: 'channel.update',
      userId: FIXTURE_CHANNEL.id,
      title: 'Night one, lights off',
      categoryId: '900001',
      at: NOW,
    });
    // A channel may have neither.
    expect(event(EVENTSUB.channelUpdate({ title: '', categoryId: '' }))).toMatchObject({
      title: '',
      categoryId: null,
    });
    for (const gone of [false, true]) {
      expect(event(EVENTSUB.authorizationRevoke({ gone }))).toEqual({
        type: 'user.authorization.revoke',
        userId: FIXTURE_CHANNEL.id,
        at: NOW,
      });
    }
    expect(event(EVENTSUB.revocation('stream.online', 'version_removed', { id: 'sub-1' }))).toEqual(
      { type: 'revocation', subscriptionId: 'sub-1', reason: 'version_removed', at: NOW },
    );
    // A reason outside Twitch's own form is not carried into our logs and alerts.
    expect(event(EVENTSUB.revocation('stream.online', 'Because <b>'))).toMatchObject({
      reason: 'unknown',
    });
  });

  it('acts on nothing it does not know: other types, reruns, and shapes Twitch never sends', () => {
    const other = (body: unknown, type: string) =>
      expect(read(body)).toEqual({ kind: 'other', type });
    other(EVENTSUB.streamOnline({ type: 'rerun' }), 'stream.online');
    other(EVENTSUB.streamOnline({ startedAt: 'soon' }), 'stream.online');
    other(EVENTSUB.streamOnline({ userId: '12a' }), 'stream.online');
    const { subscription, event } = EVENTSUB.streamOffline();
    other({ subscription: { ...subscription, type: 'channel.follow' }, event }, 'channel.follow');
    // Names an object already has, and our own word for a revocation, are no event types.
    for (const type of ['constructor', 'revocation']) {
      other({ subscription: { ...subscription, type }, event }, type);
    }
    // An enabled subscription without an event, and a check without its challenge.
    other({ subscription }, 'stream.offline');
    other(
      { subscription: EVENTSUB.challenge('stream.offline').subscription, challenge: '' },
      'stream.offline',
    );
    for (const body of ['not json', '[]', 'null', '{}', '{"subscription":{"id":"x"}}']) {
      expect(readEventSub(Buffer.from(body), NOW)).toBeNull();
    }
  });

  it('stores an event as the few fields we act on, and reads it back the same', () => {
    const events: TwitchEvent[] = [
      EVENTSUB.streamOnline(),
      EVENTSUB.streamOffline(),
      EVENTSUB.streamOffline({ streamId: null }),
      EVENTSUB.channelUpdate(),
      EVENTSUB.channelUpdate({ categoryId: '' }),
      EVENTSUB.authorizationRevoke(),
      EVENTSUB.revocation('stream.offline', 'notification_failures_exceeded'),
    ].map((body) => {
      const message = read(body);
      if (message?.kind !== 'event') throw new Error('not an event');
      return message.event;
    });
    const stored = events.map((event) => ({ type: event.type, payload: storedTwitchEvent(event) }));
    expect(stored.map(({ type, payload }) => readStoredTwitchEvent(type, payload))).toEqual(events);
    // The channel's name, its language and labels, and what its category is called are in none.
    const text = JSON.stringify(stored);
    for (const word of [FIXTURE_CHANNEL.name, FIXTURE_CHANNEL.login, 'Mature', 'Horror']) {
      expect(text).not.toContain(word);
    }
    expect(stored[0]?.payload).toEqual({
      sent_at: NOW.toISOString(),
      broadcaster_user_id: FIXTURE_CHANNEL.id,
      type: 'live',
      started_at: '2026-12-24T18:04:21.123Z',
    });
    for (const payload of [{}, null, { sent_at: 'x' }, { sent_at: NOW.toISOString() }]) {
      expect(readStoredTwitchEvent('stream.online', payload)).toBeNull();
    }
    expect(readStoredTwitchEvent('revocation', { sent_at: NOW.toISOString() })).toBeNull();
  });

  it('says which revoked subscriptions may be made again', () => {
    for (const reason of ['user_removed', 'authorization_revoked']) {
      expect(isFinalRevocation(reason)).toBe(true);
    }
    for (const reason of ['notification_failures_exceeded', 'version_removed', 'something_new']) {
      expect(isFinalRevocation(reason)).toBe(false);
    }
  });
});
