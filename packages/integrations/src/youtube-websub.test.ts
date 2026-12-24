import { describe, expect, it } from 'vitest';

import {
  FIXTURE_YOUTUBE_CHANNEL as CHANNEL,
  HubStandIn,
  WEBSUB_CALLBACKS,
  WEBSUB_FIXTURE_SECRET as SECRET,
  webSubCall,
  YOUTUBE_NOTICE,
} from './fixtures';
import {
  feedChannel,
  readWebSubCheck,
  verifyWebSub,
  webSubCallbacks,
  webSubHub,
  webSubSettings,
  webSubSignature,
  youTubeFeed,
} from './youtube-websub';

const CALLBACK = `${WEBSUB_CALLBACKS}/3f0c7a52-6a0e-4d0c-9d1c-5b1f6a7e8c90`;

describe('WebSub signatures (plan 10.2)', () => {
  const body = Buffer.from(YOUTUBE_NOTICE.changed({ id: 'dQ4w9WgXcQr' }));
  const sign = (algorithm?: string, secret = SECRET) => webSubSignature(secret, body, algorithm);

  it('signs the body alone with HMAC-SHA1, as Google’s hub does', () => {
    // Computed with openssl.
    const [secret, small] = ['0123456789abcdef', Buffer.from('<feed/>')];
    expect(webSubSignature(secret, small)).toBe('sha1=c8a2758f0ecb063038277c94fefbfa6806785299');
    expect(webSubSignature(secret, small, 'sha256')).toBe(
      'sha256=8d40576aa42f91b2f96668862896800ac763cef8e3952ae7f4f95daed34004b7',
    );
  });

  it('accepts what is signed with our secret, with any hash WebSub allows', () => {
    for (const algorithm of ['sha1', 'sha256', 'sha384', 'sha512']) {
      expect(verifyWebSub(body, sign(algorithm), SECRET)).toEqual({ ok: true });
    }
    expect(verifyWebSub(body, sign().toUpperCase(), SECRET)).toEqual({ ok: true });
  });

  it('refuses another secret, a changed body, a cut or missing signature, another hash', () => {
    const bad = { ok: false, reason: 'bad_signature' };
    expect(verifyWebSub(body, sign('sha1', `${SECRET}!`), SECRET)).toEqual(bad);
    expect(verifyWebSub(Buffer.concat([body, Buffer.from(' ')]), sign(), SECRET)).toEqual(bad);
    for (const signature of [
      sign().slice(0, -1),
      sign().replace('sha1=', 'sha256='),
      sign().replace('sha1=', ''),
      'sha1=',
      '=',
      'sha1',
      webSubSignature(SECRET, body, 'md5'),
      `${sign()}, ${sign()}`,
    ]) {
      expect(verifyWebSub(body, signature, SECRET), signature).toEqual(bad);
    }
    const missing = { ok: false, reason: 'missing_signature' };
    expect(verifyWebSub(body, undefined, SECRET)).toEqual(missing);
    expect(verifyWebSub(body, '', SECRET)).toEqual(missing);
  });
});

describe('the hub’s calls to our callback (plan 10.2)', () => {
  const read = (query: string) => readWebSubCheck(Object.fromEntries(new URLSearchParams(query)));

  it('reads a check of a subscription, with its lease', () => {
    expect(read(webSubCall('subscribe', { leaseSeconds: 432_000, challenge: '1043~x y' }))).toEqual(
      { mode: 'subscribe', channelId: CHANNEL.id, challenge: '1043~x y', leaseSeconds: 432_000 },
    );
    expect(read(webSubCall('unsubscribe'))).toEqual({
      mode: 'unsubscribe',
      channelId: CHANNEL.id,
      challenge: '10438021895320498121',
    });
    expect(read(webSubCall('denied', { reason: 'no\r\nsuch  topic' }))).toEqual({
      mode: 'denied',
      channelId: CHANNEL.id,
      reason: 'no such  topic',
    });
  });

  it('never counts on a longer lease than we asked for, nor on one it cannot read', () => {
    const leaseOf = (lease: string) => {
      const query = new URLSearchParams(webSubCall('subscribe'));
      query.set('hub.lease_seconds', lease);
      const check = read(query.toString());
      return check?.mode === 'subscribe' ? check.leaseSeconds : null;
    };
    expect(leaseOf('300')).toBe(300);
    expect(leaseOf('999999999999')).toBe(828_000);
    for (const unread of ['', '0', '-5', '1e9', 'forever']) expect(leaseOf(unread)).toBe(86_400);
  });

  it('answers nothing that is not a hub’s call about a channel’s uploads', () => {
    const without = (name: string) => {
      const query = new URLSearchParams(webSubCall('subscribe'));
      query.delete(name);
      return query.toString();
    };
    const queries = [
      '',
      without('hub.mode'),
      without('hub.topic'),
      without('hub.challenge'),
      webSubCall('publish'),
      webSubCall('subscribe', { channelId: 'mossyrook' }),
      webSubCall('subscribe', { challenge: 'a\r\nset-cookie: x=1' }),
      webSubCall('subscribe', { challenge: 'x'.repeat(1001) }),
    ];
    for (const query of queries) expect(read(query), query).toBeNull();
    // The same name twice, as Fastify reads it.
    const twice = Object.fromEntries(new URLSearchParams(webSubCall('subscribe')));
    expect(readWebSubCheck({ ...twice, 'hub.challenge': ['1', '2'] })).toBeNull();
    expect(readWebSubCheck(null)).toBeNull();
  });

  it('reads whose feed a topic is, however the hub writes it', () => {
    expect(feedChannel(youTubeFeed(CHANNEL.id))).toBe(CHANNEL.id);
    const plain = `https://www.youtube.com/feeds/videos.xml?channel_id=${CHANNEL.id}`;
    expect(feedChannel(plain)).toBe(CHANNEL.id);
    for (const other of [
      `https://youtube.example/xml/feeds/videos.xml?channel_id=${CHANNEL.id}`,
      `https://www.youtube.com/channel/${CHANNEL.id}`,
      'https://www.youtube.com/xml/feeds/videos.xml',
      'https://www.youtube.com/xml/feeds/videos.xml?channel_id=UCshort',
      'not a feed',
      undefined,
    ]) {
      expect(feedChannel(other)).toBeNull();
    }
  });
});

describe('asking the hub (plan 10.2)', () => {
  it('asks for a channel’s uploads with our callback, secret and the longest lease', async () => {
    const stand = new HubStandIn();
    const hub = webSubHub(stand.settings);
    const request = { channelId: CHANNEL.id, callback: CALLBACK, secret: SECRET };
    await hub.ask({ mode: 'subscribe', ...request });
    await hub.ask({ mode: 'unsubscribe', ...request });
    const topic = `https://www.youtube.com/xml/feeds/videos.xml?channel_id=${CHANNEL.id}`;
    expect(stand.requests).toEqual([
      { mode: 'subscribe', topic, callback: CALLBACK, secret: SECRET, leaseSeconds: 828_000 },
      { mode: 'unsubscribe', topic, callback: CALLBACK, secret: null, leaseSeconds: null },
    ]);
  });

  it('sends the form over https, and follows no redirect with it', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const hub = webSubHub({
      fetch: ((url: string, init: RequestInit) => {
        calls.push({ url, init });
        return Promise.resolve(new Response(null, { status: 204 }));
      }) as typeof globalThis.fetch,
    });
    await hub.ask({
      mode: 'subscribe',
      channelId: CHANNEL.id,
      callback: CALLBACK,
      secret: SECRET,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://pubsubhubbub.appspot.com/subscribe');
    expect(calls[0]?.init).toMatchObject({ method: 'POST', redirect: 'error' });
    expect(new Headers(calls[0]?.init.headers).get('content-type')).toBe(
      'application/x-www-form-urlencoded',
    );
  });

  it('says what the hub said, never the address it is to keep to itself', async () => {
    const stand = new HubStandIn();
    const hub = webSubHub(stand.settings);
    const ask = () =>
      hub.ask({ mode: 'subscribe', channelId: CHANNEL.id, callback: CALLBACK, secret: SECRET });
    stand.fail(503);
    await expect(ask()).rejects.toMatchObject({
      name: 'WebSubHubError',
      status: 503,
      message: 'the hub answered 503: Error trying to confirm (callback)',
    });
    stand.fail(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }));
    await expect(ask()).rejects.toMatchObject({
      status: null,
      message: 'the hub could not be reached: fetch failed (ECONNRESET)',
    });
  });

  it('waits no longer than it may for a hub that never answers', async () => {
    const never = ((_url: string, { signal }: RequestInit) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason as Error));
      })) as typeof globalThis.fetch;
    const hub = webSubHub({ fetch: never, timeoutMs: 20 });
    const request = {
      mode: 'subscribe',
      channelId: CHANNEL.id,
      callback: CALLBACK,
      secret: SECRET,
    } as const;
    await expect(hub.ask(request)).rejects.toMatchObject({ name: 'WebSubHubError' });
    // A job that has run out of time stops with its own reason, not the hub's.
    const stopped = AbortSignal.abort(new Error('the job is over'));
    await expect(hub.ask(request, { signal: stopped })).rejects.toThrow('the job is over');
  });
});

describe('where the hub delivers, and with what (plan 10.2)', () => {
  it('is our site over https, whatever its port', () => {
    expect(webSubCallbacks('https://streamerpay.example')).toBe(WEBSUB_CALLBACKS);
    expect(webSubCallbacks('https://streamerpay.example:8443')).toBe(
      'https://streamerpay.example:8443/webhooks/youtube',
    );
    expect(webSubCallbacks('http://localhost:3000')).toBeNull();
  });

  it('has a fingerprint that a new secret or address changes', () => {
    const ours = webSubSettings(SECRET, WEBSUB_CALLBACKS);
    expect(ours).toMatch(/^[0-9a-f]{16}$/);
    expect(webSubSettings(SECRET, WEBSUB_CALLBACKS)).toBe(ours);
    expect(webSubSettings(`${SECRET}!`, WEBSUB_CALLBACKS)).not.toBe(ours);
    expect(webSubSettings(SECRET, 'https://other.example/webhooks/youtube')).not.toBe(ours);
  });
});
