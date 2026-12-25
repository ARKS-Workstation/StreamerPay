import { TWITCH_API_ORIGIN, TwitchApiError } from './twitch';
import {
  appRequests,
  fields,
  refusal,
  twitchAppToken,
  TwitchRateLimitedError,
  type Answer,
  type CallOptions,
  type TwitchAppSettings,
  type TwitchAppToken,
} from './twitch-app';

/**
 * Twitch's Helix API for stream monitoring (plan 10.1, T43): Get Users, Get Streams, Get Games and
 * EventSub subscriptions, called with the app access token (`twitch-app.ts`).
 *
 * - A 401 replaces the token once and tries again; a second 401 is an error.
 * - Twitch counts requests in one bucket per application, full again within a minute. The answer
 *   that empties it, or a 429, holds every later call until the reset time Twitch gives. A call
 *   waits up to `maxWaitMs` and otherwise fails with `TwitchRateLimitedError`, saying when.
 * - A 5xx or a dropped connection is tried once more, then left to the caller's own retries.
 *
 * Answers are read field by field: anything the API does not document is an error, never a guess.
 */

export interface TwitchHelixSettings extends TwitchAppSettings {
  /** Default `TWITCH_API_ORIGIN`. */
  apiOrigin?: string;
  /** The longest one call waits for the rate limit. Default a minute, which always outlasts it. */
  maxWaitMs?: number;
}

export interface HelixUser {
  id: string;
  /** Lowercase: the channel's URL name. */
  login: string;
  displayName: string;
  avatarUrl: string | null;
  /** When the account, and so its channel, was made; null when Twitch does not say. */
  createdAt: Date | null;
}

export interface HelixStream {
  /** The stream's own ID, new each time a channel goes live. */
  id: string;
  userId: string;
  /** The category's ID; null when the streamer set none. */
  gameId: string | null;
  title: string;
  startedAt: Date;
  /** How many are watching, as of a minute or two ago; null when Twitch does not say. */
  viewers: number | null;
}

/** A category on Twitch, which for a game comes from its entry on IGDB. */
export interface HelixGame {
  /** What a stream's `gameId` says. */
  id: string;
  name: string;
  /** Null when Twitch names none, as for "Just Chatting". */
  igdbId: number | null;
}

/** An EventSub subscription as Twitch keeps it. */
export interface EventSubSubscription {
  id: string;
  /** `enabled`, `webhook_callback_verification_pending`, or why it no longer delivers. */
  status: string;
  type: string;
  version: string;
  condition: Record<string, string>;
  /** Where it delivers; null for one that is not a webhook. */
  callback: string | null;
  cost: number;
}

/** What every subscription together costs against the application's limit. */
export interface EventSubCost {
  totalCost: number;
  maxTotalCost: number;
}

export interface NewSubscription {
  type: string;
  version: string;
  condition: Record<string, string>;
  /** On https and port 443, as Twitch requires. */
  callback: string;
  /** What Twitch signs its messages with: 10 to 100 ASCII characters. */
  secret: string;
}

export type CreatedSubscription =
  | { outcome: 'created'; subscription: EventSubSubscription; cost: EventSubCost }
  /** One with this type and condition is there already, with its ID when Twitch gives it. */
  | { outcome: 'exists'; id: string | null }
  /** The application is at its limit, where even free subscriptions fail (plan 10.1). */
  | { outcome: 'limit' };

export interface TwitchHelix {
  /** The accounts that exist, in Twitch's order; an unknown ID or login is left out. */
  users(
    who: { ids?: readonly string[]; logins?: readonly string[] },
    options?: CallOptions,
  ): Promise<HelixUser[]>;
  /**
   * When the newest of the channel's videos was made, whatever kind it is; null when it has none.
   * Twitch keeps past broadcasts only for channels that ask it to, and only for some weeks: having
   * none does not mean that the channel was not live.
   */
  latestVideoAt(userId: string, options?: CallOptions): Promise<Date | null>;
  /**
   * How many follow a channel. Twitch gives the number to anybody and says who they are only to the
   * channel's own moderators: we ask for the number, and read nothing else.
   */
  followers(userId: string, options?: CallOptions): Promise<number>;
  /** Which of these channels are live now. */
  streamsByUser(userIds: readonly string[], options?: CallOptions): Promise<HelixStream[]>;
  /**
   * Every live stream in these categories, whoever is streaming. `complete` is false when there
   * were more pages than we read.
   */
  streamsByGame(
    gameIds: readonly string[],
    options?: CallOptions,
  ): Promise<{ streams: HelixStream[]; complete: boolean }>;
  /** The categories with these IDs, exact names or IGDB IDs; one Twitch does not have is left out. */
  games(
    which: { ids?: readonly string[]; names?: readonly string[]; igdbIds?: readonly number[] },
    options?: CallOptions,
  ): Promise<HelixGame[]>;
  createSubscription(
    subscription: NewSubscription,
    options?: CallOptions,
  ): Promise<CreatedSubscription>;
  /**
   * Every subscription of our application, of any status and for any callback, or only those about
   * one user.
   */
  subscriptions(
    options?: CallOptions & { userId?: string },
  ): Promise<{ subscriptions: EventSubSubscription[]; cost: EventSubCost }>;
  /** True when Twitch deleted it, false when it was gone already. */
  deleteSubscription(id: string, options?: CallOptions): Promise<boolean>;
}

/** Twitch takes at most this many IDs in one request, and gives as many streams on a page. */
const PER_REQUEST = 100;

/** Get Streams by category stops here: 5,000 streams, in at most 50 of the minute's 800 calls. */
const MAX_STREAM_PAGES = 50;

/** Room for the three subscriptions of each of 33,000 streamers. */
const MAX_SUBSCRIPTION_PAGES = 1000;

/** How often one call may meet a 429 before it gives up. */
const MAX_THROTTLED = 2;

const MINUTE_MS = 60_000;

const ID = /^[0-9]{1,20}$/;

/** A count from a header, or null when it is missing or not a number. */
const count = (value: string | null): number | null =>
  value !== null && /^\d{1,12}$/.test(value.trim()) ? Number(value) : null;

const text = (value: unknown): string | null =>
  typeof value === 'string' && value !== '' ? value : null;

const time = (value: unknown): Date | null => {
  const at = new Date(text(value) ?? Number.NaN);
  return Number.isNaN(at.getTime()) ? null : at;
};

const chunks = <T>(items: readonly T[]): T[][] =>
  Array.from({ length: Math.ceil(items.length / PER_REQUEST) }, (_, i) =>
    items.slice(i * PER_REQUEST, (i + 1) * PER_REQUEST),
  );

/** Our own IDs, once each. A malformed one is our mistake, so it fails before Twitch sees it. */
function ids(values: readonly string[]): string[] {
  for (const value of values) {
    if (!ID.test(value)) throw new TypeError('not a Twitch ID');
  }
  return [...new Set(values)];
}

/** The entries of an answer's `data`, read by `read`, which gives null for one it cannot use. */
function entries<T>(what: string, answer: Answer, read: (entry: unknown) => T | null): T[] {
  const { data } = fields(answer.body);
  if (!Array.isArray(data)) {
    throw new TwitchApiError(`${what}: Twitch's answer has no data`, answer.status);
  }
  const found = data.map(read).filter((entry) => entry !== null);
  // One odd entry among others is left out. When none can be used, the API has changed.
  if (data.length > 0 && found.length === 0) {
    throw new TwitchApiError(`${what}: Twitch's answer has an unknown shape`, answer.status);
  }
  return found;
}

function readUser(entry: unknown): HelixUser | null {
  const user = fields(entry);
  const id = text(user.id);
  const login = text(user.login);
  if (!id || !ID.test(id) || !login) return null;
  return {
    id,
    login: login.toLowerCase(),
    displayName: text(user.display_name) ?? login,
    avatarUrl: text(user.profile_image_url),
    createdAt: time(user.created_at),
  };
}

/** A number of people; null for anything else. */
const people = (value: unknown): number | null =>
  Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : null;

function readStream(entry: unknown): HelixStream | null {
  const stream = fields(entry);
  const id = text(stream.id);
  const userId = text(stream.user_id);
  const startedAt = time(stream.started_at);
  if (!id || !ID.test(id) || !userId || !ID.test(userId) || !startedAt) return null;
  return {
    id,
    userId,
    gameId: text(stream.game_id),
    title: typeof stream.title === 'string' ? stream.title : '',
    startedAt,
    viewers: people(stream.viewer_count),
  };
}

function readGame(entry: unknown): HelixGame | null {
  const game = fields(entry);
  const id = text(game.id);
  const name = text(game.name);
  if (!id || !ID.test(id) || !name) return null;
  const igdbId = Number(text(game.igdb_id) ?? Number.NaN);
  return { id, name, igdbId: Number.isSafeInteger(igdbId) && igdbId > 0 ? igdbId : null };
}

/** A subscription as the API lists it, and as EventSub's own messages carry it. */
export function readSubscription(entry: unknown): EventSubSubscription | null {
  const subscription = fields(entry);
  const id = text(subscription.id);
  const status = text(subscription.status);
  const type = text(subscription.type);
  const version = text(subscription.version);
  if (!id || !status || !type || !version) return null;
  const transport = fields(subscription.transport);
  return {
    id,
    status,
    type,
    version,
    condition: Object.fromEntries(
      Object.entries(fields(subscription.condition)).filter(
        (pair): pair is [string, string] => typeof pair[1] === 'string',
      ),
    ),
    callback: transport.method === 'webhook' ? text(transport.callback) : null,
    cost: typeof subscription.cost === 'number' ? subscription.cost : 0,
  };
}

function readCost(answer: Answer): EventSubCost {
  const { total_cost: total, max_total_cost: max } = fields(answer.body);
  return {
    totalCost: typeof total === 'number' ? total : 0,
    maxTotalCost: typeof max === 'number' ? max : 0,
  };
}

export function twitchHelix(
  settings: TwitchHelixSettings,
  token: TwitchAppToken = twitchAppToken(settings),
): TwitchHelix {
  const requests = appRequests(settings);
  const base = `${(settings.apiOrigin ?? TWITCH_API_ORIGIN).replace(/\/+$/, '')}/helix`;
  const maxWaitMs = settings.maxWaitMs ?? MINUTE_MS;
  /** No call goes out before this time: the bucket is empty until then. */
  let heldUntil = 0;

  /** Notes an emptied bucket. True when this answer was refused for it. */
  const throttled = (answer: Answer): boolean => {
    const remaining = count(answer.headers.get('ratelimit-remaining'));
    // Creating a subscription over EventSub's own limit is a 429 too, with calls remaining.
    const refused = answer.status === 429 && !(remaining !== null && remaining > 0);
    if (remaining === 0 || refused) {
      const now = requests.clock();
      const reset = count(answer.headers.get('ratelimit-reset'));
      // Between a second and a minute, whatever the header says or our clock is off by.
      const until = reset === null ? now + MINUTE_MS : reset * 1000;
      heldUntil = Math.min(Math.max(until, now + 1000), now + MINUTE_MS);
    }
    return refused;
  };

  const waitForBucket = async (signal: AbortSignal | undefined): Promise<void> => {
    const wait = heldUntil - requests.clock();
    if (wait <= 0) return;
    if (wait > maxWaitMs) throw new TwitchRateLimitedError(new Date(heldUntil));
    await requests.sleep(wait, signal);
  };

  const call = async (
    path: string,
    query: URLSearchParams,
    options: CallOptions,
    init: { method?: string; body?: unknown } = {},
  ): Promise<Answer> => {
    const url = `${base}/${path}${query.size > 0 ? `?${query.toString()}` : ''}`;
    let refused: string | undefined;
    for (let throttles = 0; ;) {
      await waitForBucket(options.signal);
      const bearer = await token.get(refused);
      const answer = await requests.send(
        url,
        {
          method: init.method ?? 'GET',
          headers: {
            Authorization: `Bearer ${bearer}`,
            'Client-Id': settings.clientId,
            Accept: 'application/json',
            ...(init.body === undefined ? {} : { 'Content-Type': 'application/json' }),
          },
          ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        },
        options.signal,
      );
      if (throttled(answer)) {
        throttles += 1;
        if (throttles > MAX_THROTTLED) throw new TwitchRateLimitedError(new Date(heldUntil));
      } else if (answer.status === 401 && refused === undefined) {
        refused = bearer;
      } else {
        return answer;
      }
    }
  };

  const get = async (
    what: string,
    path: string,
    query: URLSearchParams,
    options: CallOptions,
  ): Promise<Answer> => {
    const answer = await call(path, query, options);
    if (answer.status !== 200) throw refusal(what, answer);
    return answer;
  };

  /**
   * Reads pages until Twitch gives no cursor: a short page is not the last one. False when it
   * stopped at `most` pages, or because Twitch gave a cursor it had given before.
   */
  const pages = async (
    what: string,
    path: string,
    query: URLSearchParams,
    options: CallOptions,
    most: number,
    page: (answer: Answer) => void,
  ): Promise<boolean> => {
    const seen = new Set<string>();
    for (let n = 0; n < most; n += 1) {
      const answer = await get(what, path, query, options);
      page(answer);
      const cursor = text(fields(fields(answer.body).pagination).cursor);
      if (!cursor) return true;
      if (seen.has(cursor)) return false;
      seen.add(cursor);
      query.set('after', cursor);
    }
    return false;
  };

  const list = (name: string, values: readonly string[]): [string, string][] =>
    values.map((value) => [name, value]);

  return {
    async users(who, options = {}) {
      const asked = [
        ...list('id', ids(who.ids ?? [])),
        ...list('login', [...new Set((who.logins ?? []).map((login) => login.toLowerCase()))]),
      ];
      const found: HelixUser[] = [];
      for (const some of chunks(asked)) {
        const what = 'Twitch did not give the users';
        const answer = await get(what, 'users', new URLSearchParams(some), options);
        found.push(...entries(what, answer, readUser));
      }
      return found;
    },

    async latestVideoAt(userId, options = {}) {
      const what = 'Twitch did not give the videos of a channel';
      const query = new URLSearchParams([...list('user_id', ids([userId])), ['first', '1']]);
      const answer = await get(what, 'videos', query, options);
      // The newest comes first.
      const [latest] = entries(what, answer, (entry) => time(fields(entry).created_at));
      return latest ?? null;
    },

    async followers(userId, options = {}) {
      const what = 'Twitch did not say how many follow a channel';
      const query = new URLSearchParams([...list('broadcaster_id', ids([userId])), ['first', '1']]);
      const answer = await get(what, 'channels/followers', query, options);
      const total = people(fields(answer.body).total);
      if (total === null) throw new TwitchApiError(`${what}: the answer has no number`, 200);
      return total;
    },

    async streamsByUser(userIds, options = {}) {
      const found = new Map<string, HelixStream>();
      for (const some of chunks(ids(userIds))) {
        const what = 'Twitch did not give the streams';
        // A channel has one stream at a time, so one page holds every answer.
        const query = new URLSearchParams([...list('user_id', some), ['first', '100']]);
        for (const stream of entries(
          what,
          await get(what, 'streams', query, options),
          readStream,
        )) {
          found.set(stream.id, stream);
        }
      }
      return [...found.values()];
    },

    async streamsByGame(gameIds, options = {}) {
      const found = new Map<string, HelixStream>();
      let complete = true;
      for (const some of chunks(ids(gameIds))) {
        const what = 'Twitch did not give the streams of a category';
        const query = new URLSearchParams([...list('game_id', some), ['first', '100']]);
        // The order is by viewers and moves between pages, so one stream can come twice.
        const all = await pages(what, 'streams', query, options, MAX_STREAM_PAGES, (answer) => {
          for (const stream of entries(what, answer, readStream)) found.set(stream.id, stream);
        });
        complete &&= all;
      }
      return { streams: [...found.values()], complete };
    },

    async games(which, options = {}) {
      const asked = [
        ...list('id', ids(which.ids ?? [])),
        ...list('name', [...new Set(which.names ?? [])]),
        ...list('igdb_id', ids((which.igdbIds ?? []).map(String))),
      ];
      const found = new Map<string, HelixGame>();
      for (const some of chunks(asked)) {
        const what = 'Twitch did not give the categories';
        const answer = await get(what, 'games', new URLSearchParams(some), options);
        // One category can answer to its name and to its IGDB ID.
        for (const game of entries(what, answer, readGame)) found.set(game.id, game);
      }
      return [...found.values()];
    },

    async createSubscription(subscription, options = {}) {
      const answer = await call('eventsub/subscriptions', new URLSearchParams(), options, {
        method: 'POST',
        body: {
          type: subscription.type,
          version: subscription.version,
          condition: subscription.condition,
          transport: {
            method: 'webhook',
            callback: subscription.callback,
            secret: subscription.secret,
          },
        },
      });
      // Created, unless an earlier try got through before its answer was lost.
      if (answer.status === 409) return { outcome: 'exists', id: text(fields(answer.body).id) };
      if (answer.status === 429) return { outcome: 'limit' };
      const what = 'Twitch did not create the subscription';
      if (answer.status !== 202) throw refusal(what, answer);
      const [created] = entries(what, answer, readSubscription);
      if (!created) throw new TwitchApiError(`${what}: the answer names none`, answer.status);
      return { outcome: 'created', subscription: created, cost: readCost(answer) };
    },

    async subscriptions(options = {}) {
      const what = 'Twitch did not list the subscriptions';
      const found = new Map<string, EventSubSubscription>();
      let cost: EventSubCost = { totalCost: 0, maxTotalCost: 0 };
      const complete = await pages(
        what,
        'eventsub/subscriptions',
        new URLSearchParams(list('user_id', ids(options.userId ? [options.userId] : []))),
        options,
        MAX_SUBSCRIPTION_PAGES,
        (answer) => {
          for (const one of entries(what, answer, readSubscription)) found.set(one.id, one);
          cost = readCost(answer);
        },
      );
      // Part of a list would make us recreate what the rest of it holds.
      if (!complete) throw new TwitchApiError(`${what}: the list does not end`);
      return { subscriptions: [...found.values()], cost };
    },

    async deleteSubscription(id, options = {}) {
      const answer = await call('eventsub/subscriptions', new URLSearchParams({ id }), options, {
        method: 'DELETE',
      });
      if (answer.status === 404) return false;
      if (answer.status !== 204) throw refusal('Twitch did not delete the subscription', answer);
      return true;
    },
  };
}
