import { setTimeout as pause } from 'node:timers/promises';

import { TWITCH_ID_ORIGIN, TwitchApiError } from './twitch';

/**
 * Calls made as our Twitch application rather than for a person (plan 10.1): the app access token
 * that Helix, EventSub and IGDB all take, and the requests carrying it. Creator sign-in, with its
 * user tokens, is `twitch.ts`; the two share the application's credentials and nothing else.
 */

export interface TwitchAppSettings {
  clientId: string;
  clientSecret: string;
  /** Default `TWITCH_ID_ORIGIN`; tests and the UI checks point it at their stand-in. */
  idOrigin?: string;
  fetch?: typeof globalThis.fetch;
  /** For one request, reading its answer included. */
  timeoutMs?: number;
  /** The time in milliseconds. */
  clock?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** Every call can be cut short, such as by a job that has run out of time. */
export interface CallOptions {
  signal?: AbortSignal | undefined;
}

/** What came back, its body already read and parsed (null when it is empty or not JSON). */
export interface Answer {
  status: number;
  headers: Headers;
  body: unknown;
}

/** Twitch's rate limit is used up for longer than the caller would wait. */
export class TwitchRateLimitedError extends TwitchApiError {
  constructor(readonly retryAt: Date) {
    super(`Twitch's rate limit is used up until ${retryAt.toISOString()}`, 429);
    this.name = 'TwitchRateLimitedError';
  }
}

/** How long to leave Twitch alone before the one more try a 5xx or a dropped connection gets. */
const SECOND_TRY_AFTER_MS = 1000;

/** The defaults filled in, shared by the token and every client that uses it. */
export function appRequests(settings: TwitchAppSettings, service = 'Twitch') {
  const fetcher = settings.fetch ?? globalThis.fetch;
  const timeoutMs = settings.timeoutMs ?? 10_000;
  const clock = settings.clock ?? Date.now;
  const sleep =
    settings.sleep ?? ((ms: number, signal?: AbortSignal) => pause(ms, undefined, { signal }));

  const once = async (url: string, init: RequestInit, signal?: AbortSignal): Promise<Answer> => {
    signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(timeoutMs);
    try {
      const response = await fetcher(url, {
        ...init,
        // These endpoints never redirect, and our token must not follow a redirect elsewhere.
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      const text = await response.text();
      return { status: response.status, headers: response.headers, body: parsed(text) };
    } catch (error) {
      signal?.throwIfAborted();
      throw new TwitchApiError(`${service} could not be reached: ${reason(error)}`);
    }
  };

  return {
    clock,
    sleep,
    /**
     * One request, and after a 5xx or a dropped connection a second, as Twitch asks of a 503.
     * What still fails is left to the caller's own retries (a job's backoff).
     */
    async send(url: string, init: RequestInit, signal?: AbortSignal): Promise<Answer> {
      const first = await once(url, init, signal).catch((error: unknown) => {
        if (error instanceof TwitchApiError) return null;
        throw error;
      });
      if (first && first.status < 500) return first;
      await sleep(SECOND_TRY_AFTER_MS, signal);
      return once(url, init, signal);
    },
  };
}

/** `fetch` says only "fetch failed"; what went wrong is the code of its cause. */
function reason(error: unknown): string {
  const { message, cause } = error as Error & { cause?: { code?: unknown } };
  return typeof cause?.code === 'string' ? `${message} (${cause.code})` : message;
}

function parsed(text: string): unknown {
  if (text === '') return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/** The object inside an answer, or an empty one: every field is then checked where it is read. */
export const fields = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};

/** Twitch's own words for a refusal, kept short and printable, for our logs and alerts. */
export function refusal(what: string, answer: Answer): TwitchApiError {
  const { message } = fields(answer.body);
  const said = typeof message === 'string' ? message.replace(/[^\x20-\x7e]+/g, ' ').trim() : '';
  return new TwitchApiError(
    `${what} (HTTP ${answer.status}${said ? `: ${said.slice(0, 160)}` : ''})`,
    answer.status,
  );
}

export interface TwitchAppToken {
  /**
   * The app access token. Pass the token Twitch has just refused to get another one; when
   * somebody else has already replaced it, theirs is given.
   */
  get(refused?: string): Promise<string>;
}

/**
 * The app access token (the client credentials grant), kept in memory only. It is renewed an hour
 * before it runs out, and callers who need it at the same moment share one request.
 */
export function twitchAppToken(settings: TwitchAppSettings): TwitchAppToken {
  const requests = appRequests(settings);
  const url = `${(settings.idOrigin ?? TWITCH_ID_ORIGIN).replace(/\/+$/, '')}/oauth2/token`;
  let current: { value: string; renewAt: number } | undefined;
  let asking: Promise<string> | undefined;

  const ask = async (): Promise<string> => {
    // Without a caller's signal: the answer is for everyone who is waiting.
    const answer = await requests.send(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: new URLSearchParams({
        client_id: settings.clientId,
        client_secret: settings.clientSecret,
        grant_type: 'client_credentials',
      }).toString(),
    });
    if (answer.status !== 200) throw refusal('Twitch gave no app access token', answer);
    const { access_token: value, expires_in: seconds } = fields(answer.body);
    if (typeof value !== 'string' || !/^[\x21-\x7e]{1,1024}$/.test(value)) {
      throw new TwitchApiError('Twitch gave an app access token we cannot use', answer.status);
    }
    // A token without a stated life is used until Twitch refuses it, and asked for daily.
    const life = typeof seconds === 'number' && seconds > 0 ? seconds : 86_400;
    // An hour early, or a tenth of its life early when it is short.
    const renewIn = life - Math.min(3600, life / 10);
    current = { value, renewAt: requests.clock() + renewIn * 1000 };
    return value;
  };

  return {
    get(refused) {
      if (current && current.value !== refused && requests.clock() < current.renewAt) {
        return Promise.resolve(current.value);
      }
      asking ??= ask().finally(() => {
        asking = undefined;
      });
      return asking;
    },
  };
}
