import { createHmac, timingSafeEqual } from 'node:crypto';

import { fields, type CallOptions } from './twitch-app';

/**
 * YouTube's push notifications (plan 10.2): a WebSub subscription at Google's hub to the feed of
 * each channel's uploads. The hub answers a request with "accepted" and then calls our callback to
 * ask whether we meant it, with the lease it gives; from then on it posts to the same address
 * whatever changes in the feed, signed with the secret we made the subscription with.
 */

/** Google's hub, where YouTube publishes. */
export const WEBSUB_HUB = 'https://pubsubhubbub.appspot.com/subscribe';

/** Close to ten days, the longest lease the hub is known to give. */
export const WEBSUB_LEASE_SECONDS = 828_000;

const CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/;

/** The feed of a channel's uploads: what a subscription is to. */
export const youTubeFeed = (channelId: string): string =>
  `https://www.youtube.com/xml/feeds/videos.xml?channel_id=${channelId}`;

/** Whose uploads a feed is of; null when it is not such a feed. */
export function feedChannel(feed: unknown): string | null {
  if (typeof feed !== 'string' || !URL.canParse(feed)) return null;
  const url = new URL(feed);
  const channelId = url.searchParams.get('channel_id') ?? '';
  return url.host === 'www.youtube.com' &&
    url.pathname.endsWith('/feeds/videos.xml') &&
    CHANNEL_ID.test(channelId)
    ? channelId
    : null;
}

/**
 * Where the hub delivers, up to each subscription's own ID. Null without https: the address is
 * itself a secret.
 */
export function webSubCallbacks(publicOrigin: string): string | null {
  const url = new URL(publicOrigin);
  return url.protocol === 'https:' ? `${url.origin}/webhooks/youtube` : null;
}

/**
 * A fingerprint of what subscriptions are made with: where the hub delivers, and the secret it
 * signs with. When it no longer matches ours, they have to be asked for again.
 */
export const webSubSettings = (secret: string, callbacks: string): string =>
  createHmac('sha256', secret).update(callbacks).digest('hex').slice(0, 16);

export interface WebSubRequest {
  mode: 'subscribe' | 'unsubscribe';
  channelId: string;
  /** The address the hub is to call, which nobody else may learn. */
  callback: string;
  /** What the hub signs its notices with: fewer than 200 bytes. */
  secret: string;
}

export interface WebSubHub {
  /** Asks for a subscription, or for its end. What comes of it, the hub tells our callback. */
  ask(request: WebSubRequest, options?: CallOptions): Promise<void>;
}

/** The hub refused, or could not be reached. */
export class WebSubHubError extends Error {
  constructor(
    message: string,
    readonly status: number | null = null,
  ) {
    super(message);
    this.name = 'WebSubHubError';
  }
}

export interface WebSubHubSettings {
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
}

export function webSubHub(settings: WebSubHubSettings = {}): WebSubHub {
  const fetcher = settings.fetch ?? globalThis.fetch;
  return {
    async ask({ mode, channelId, callback, secret }, { signal } = {}) {
      signal?.throwIfAborted();
      const timeout = AbortSignal.timeout(settings.timeoutMs ?? 10_000);
      const form = new URLSearchParams({
        'hub.mode': mode,
        'hub.topic': youTubeFeed(channelId),
        'hub.callback': callback,
        // Read only by older hubs: call back later rather than before answering this.
        'hub.verify': 'async',
        ...(mode === 'subscribe'
          ? { 'hub.secret': secret, 'hub.lease_seconds': String(WEBSUB_LEASE_SECONDS) }
          : {}),
      });
      let status: number;
      let text: string;
      try {
        const response = await fetcher(WEBSUB_HUB, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: form.toString(),
          // The form holds the secret, which must not follow a redirect elsewhere.
          redirect: 'error',
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
        status = response.status;
        text = await response.text();
      } catch (error) {
        signal?.throwIfAborted();
        const { message, cause } = error as Error & { cause?: { code?: unknown } };
        const code = typeof cause?.code === 'string' ? ` (${cause.code})` : '';
        throw new WebSubHubError(`the hub could not be reached: ${message}${code}`);
      }
      if (status >= 200 && status < 300) return;
      // Its own words, kept short, and without the address it repeats.
      const said = text
        .replaceAll(callback, '(callback)')
        .replace(/[^\x20-\x7e]+/g, ' ')
        .trim()
        .slice(0, 160);
      throw new WebSubHubError(`the hub answered ${status}${said ? `: ${said}` : ''}`, status);
    },
  };
}

/** The hashes a hub may sign with (WebSub, 7.1). Google's hub uses SHA-1. */
const ALGORITHMS = ['sha1', 'sha256', 'sha384', 'sha512'];

/** The `X-Hub-Signature` of a notice. */
export const webSubSignature = (secret: string, body: Buffer, algorithm = 'sha1'): string =>
  `${algorithm}=${createHmac(algorithm, secret).update(body).digest('hex')}`;

export type WebSubSignatureCheck =
  { ok: true } | { ok: false; reason: 'missing_signature' | 'bad_signature' };

/** Checks a notice against the raw bytes received, in constant time. */
export function verifyWebSub(
  body: Buffer,
  signature: string | undefined,
  secret: string,
): WebSubSignatureCheck {
  if (!signature) return { ok: false, reason: 'missing_signature' };
  const algorithm = signature.slice(0, signature.indexOf('=')).toLowerCase();
  if (!ALGORITHMS.includes(algorithm)) return { ok: false, reason: 'bad_signature' };
  const expected = Buffer.from(webSubSignature(secret, body, algorithm));
  const given = Buffer.from(signature.toLowerCase());
  return given.length === expected.length && timingSafeEqual(given, expected)
    ? { ok: true }
    : { ok: false, reason: 'bad_signature' };
}

/** What the hub asks, or tells, our callback about a subscription. */
export type WebSubCheck =
  /** Did we ask for this? The answer is the challenge itself. */
  | { mode: 'subscribe'; channelId: string; challenge: string; leaseSeconds: number }
  | { mode: 'unsubscribe'; channelId: string; challenge: string }
  /** It does not, or no longer, deliver this. */
  | { mode: 'denied'; channelId: string; reason: string };

/** A lease the hub does not state is taken for a day, so that we ask again soon. */
const UNSTATED_LEASE_SECONDS = 86_400;

/** Reads the query of a call to our callback; null when it is not one a hub makes. */
export function readWebSubCheck(query: unknown): WebSubCheck | null {
  const {
    'hub.mode': mode,
    'hub.topic': topic,
    'hub.challenge': challenge,
    'hub.lease_seconds': lease,
    'hub.reason': why,
  } = fields(query);
  const channelId = feedChannel(topic);
  if (!channelId) return null;
  if (mode === 'denied') {
    const reason = typeof why === 'string' ? why.replace(/[^\x20-\x7e]+/g, ' ').trim() : '';
    return { mode, channelId, reason: reason.slice(0, 160) };
  }
  // It is sent back as it came, so nothing but plain characters.
  if (typeof challenge !== 'string' || !/^[\x20-\x7e]{1,1000}$/.test(challenge)) return null;
  if (mode === 'unsubscribe') return { mode, channelId, challenge };
  if (mode !== 'subscribe') return null;
  const seconds = typeof lease === 'string' && /^[0-9]{1,15}$/.test(lease) ? Number(lease) : 0;
  // Never longer than we asked for: what we renew too early costs one request.
  const leaseSeconds = Math.min(seconds || UNSTATED_LEASE_SECONDS, WEBSUB_LEASE_SECONDS);
  return { mode, channelId, challenge, leaseSeconds };
}
