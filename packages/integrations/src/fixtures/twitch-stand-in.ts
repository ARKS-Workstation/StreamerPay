import { randomUUID } from 'node:crypto';

import type { IgdbSettings } from '../igdb';
import type { TwitchHelixSettings } from '../twitch-helix';

/**
 * Twitch's API as a small world in memory, for tests only: it keeps the subscriptions it is asked
 * to make, lists the streams the test puts on and the accounts it names, and answers as Helix
 * documents, so a test drives the real client (`twitchHelix`) against it and looks at what Twitch
 * would now hold. IGDB is in it too, for the games the test puts there. No real account or game is
 * in it.
 */

export interface KeptSubscription {
  id: string;
  type: string;
  version: string;
  condition: Record<string, string>;
  callback: string;
  secret: string;
  status: string;
  cost: number;
}

/** An account, as the test puts it there. */
export interface ListedAccount {
  createdAt: Date;
  /** When its videos were made, in any order; none unless the test says so. */
  videosAt?: readonly Date[];
  /** Its channel's name in addresses, its name and its picture; made up unless the test says so. */
  login?: string;
  displayName?: string;
  avatarUrl?: string;
  /** None unless the test says so. */
  followers?: number;
}

/** A live stream, as the test puts it on. */
export interface ListedStream {
  id: string;
  /** The category; empty when none is set. */
  gameId: string;
  gameName: string;
  title: string;
  startedAt: Date;
  /** Twelve unless the test says otherwise. */
  viewers?: number;
}

/** A game as Twitch and IGDB have it. */
export interface ListedGame {
  name: string;
  /** Its category on Twitch; null while there is none. */
  categoryId: string | null;
  /** Its entry on IGDB; null when it has none. */
  igdbId: number | null;
  released?: Date;
  developer?: string;
}

const answer = (status: number, body: unknown): Response =>
  new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'ratelimit-remaining': '700' },
  });

const error = (status: number, message: string, more: object = {}): Response =>
  answer(status, { error: 'Error', status, message, ...more });

const sameCondition = (a: Record<string, string>, b: Record<string, string>): boolean =>
  JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());

const PAGE = 100;

export class TwitchStandIn {
  readonly subscriptions = new Map<string, KeptSubscription>();
  /** The accounts Get Users knows, by their ID. */
  readonly accounts = new Map<string, ListedAccount>();
  /** The streams Get Streams lists now, by the ID of the channel. */
  readonly live = new Map<string, ListedStream>();
  readonly games: ListedGame[] = [];
  /** Every call in order, such as `POST eventsub/subscriptions`, or `POST /v4/games` to IGDB. */
  readonly calls: string[] = [];
  /** How many subscriptions it takes before it says the limit is reached. */
  maxTotal = Number.POSITIVE_INFINITY;
  /** Whether a 409 names the subscription that is there already. */
  namesExisting = true;
  private readonly failures: { status: number; matches: RegExp }[] = [];

  /** Settings for `twitchHelix` and `igdb` that reach this stand-in, and never wait. */
  readonly settings: TwitchHelixSettings & IgdbSettings = {
    clientId: 'clientid123456',
    clientSecret: 'fixture-client-secret-value',
    sleep: () => Promise.resolve(),
    fetch: ((url: string, init?: RequestInit) =>
      Promise.resolve(this.respond(new URL(url), init))) as typeof globalThis.fetch,
  };

  /** Answers the next `times` calls that match with this status instead. */
  fail(status: number, matches: RegExp = /./, times = 1): void {
    for (let i = 0; i < times; i += 1) this.failures.push({ status, matches });
  }

  /** Answers again, however many failures were still to come. */
  recover(): void {
    this.failures.length = 0;
  }

  /** What Twitch keeps, as a subscription somebody made before. */
  keep(given: Partial<KeptSubscription> & Pick<KeptSubscription, 'type' | 'condition'>): string {
    const id = given.id ?? randomUUID();
    this.subscriptions.set(id, {
      version: '1',
      callback: 'https://streamerpay.example/webhooks/twitch',
      secret: 'made-with-another-secret',
      status: 'enabled',
      cost: 0,
      ...given,
      id,
    });
    return id;
  }

  ofType(type: string): KeptSubscription[] {
    return [...this.subscriptions.values()].filter((one) => one.type === type);
  }

  private respond(url: URL, init: RequestInit = {}): Response {
    if (url.pathname === '/oauth2/token') {
      return answer(200, {
        access_token: 'app-token',
        expires_in: 5_000_000,
        token_type: 'bearer',
      });
    }
    const method = init.method ?? 'GET';
    const path = url.pathname.replace('/helix/', '');
    const call = `${method} ${path}`;
    this.calls.push(call);
    const failing = this.failures.findIndex(({ matches }) => matches.test(call));
    if (failing >= 0) {
      const [failure] = this.failures.splice(failing, 1);
      return error(failure?.status ?? 500, 'as the test asked');
    }
    switch (call) {
      case 'GET users': {
        const asked = new Set(url.searchParams.getAll('id'));
        const all = [...this.accounts].filter(([id]) => asked.has(id));
        return answer(200, { data: all.map(listedUser) });
      }
      case 'GET videos': {
        const user = url.searchParams.get('user_id') ?? '';
        const videos = [...(this.accounts.get(user)?.videosAt ?? [])].sort((a, b) => +b - +a);
        const first = Number(url.searchParams.get('first') ?? 20);
        const data = videos.slice(0, first).map((at) => listedVideo(user, at));
        return answer(200, { data, pagination: {} });
      }
      case 'GET channels/followers': {
        const account = this.accounts.get(url.searchParams.get('broadcaster_id') ?? '');
        if (!account) return error(400, 'The ID in broadcaster_id is not valid.');
        // Who they are is for the channel's moderators only.
        return answer(200, { total: account.followers ?? 0, data: [], pagination: {} });
      }
      case 'POST eventsub/subscriptions':
        return this.create(JSON.parse(String(init.body)) as Record<string, unknown>);
      case 'GET eventsub/subscriptions': {
        const user = url.searchParams.get('user_id');
        const all = [...this.subscriptions.values()].filter(
          (one) => user === null || Object.values(one.condition).includes(user),
        );
        return this.page(url, all.map(listed));
      }
      case 'GET streams': {
        const users = url.searchParams.getAll('user_id');
        const games = url.searchParams.getAll('game_id');
        const all = [...this.live].filter(
          ([userId, stream]) =>
            (users.length === 0 || users.includes(userId)) &&
            (games.length === 0 || games.includes(stream.gameId)),
        );
        return this.page(url, all.map(listedStream));
      }
      case 'GET games': {
        const [ids, names, igdbIds] = ['id', 'name', 'igdb_id'].map((name) =>
          url.searchParams.getAll(name),
        );
        const all = this.games.filter(
          ({ categoryId, name, igdbId }) =>
            categoryId !== null &&
            (ids?.includes(categoryId) || names?.includes(name) || igdbIds?.includes(`${igdbId}`)),
        );
        return answer(200, { data: all.map(listedCategory) });
      }
      case 'POST /v4/games': {
        const query = String(init.body);
        const id = /\bwhere id = (\d+);/.exec(query)?.[1];
        const sought = /\bsearch "([^"]*)";/.exec(query)?.[1]?.toLowerCase();
        const all = this.games.filter(
          ({ igdbId, name }) =>
            igdbId !== null &&
            (id ? igdbId === Number(id) : name.toLowerCase().includes(sought ?? '?')),
        );
        return answer(200, all.map(igdbGame));
      }
      case 'DELETE eventsub/subscriptions':
        return this.subscriptions.delete(url.searchParams.get('id') ?? '')
          ? answer(204, null)
          : error(404, 'subscription not found');
      default:
        return error(404, `the stand-in has no ${call}`);
    }
  }

  private create(body: Record<string, unknown>): Response {
    const { type, version, condition, transport } = body as unknown as KeptSubscription & {
      transport: { callback: string; secret: string };
    };
    const existing = this.ofType(type).find((one) => sameCondition(one.condition, condition));
    if (existing) {
      const named = this.namesExisting ? { id: existing.id } : {};
      return error(409, 'subscription already exists', named);
    }
    if (this.subscriptions.size >= this.maxTotal) return error(429, 'cost exceeded');
    const id = this.keep({
      type,
      version,
      condition,
      callback: transport.callback,
      secret: transport.secret,
      status: 'webhook_callback_verification_pending',
    });
    const made = this.subscriptions.get(id);
    return answer(202, { data: made ? [listed(made)] : [], ...this.costs() });
  }

  private costs() {
    const all = [...this.subscriptions.values()];
    return {
      total: all.length,
      total_cost: all.reduce((sum, one) => sum + one.cost, 0),
      max_total_cost: 10_000,
    };
  }

  private page(url: URL, all: unknown[]): Response {
    const from = Number(url.searchParams.get('after') ?? 0);
    const data = all.slice(from, from + PAGE);
    const pagination = from + PAGE < all.length ? { cursor: String(from + PAGE) } : {};
    return answer(200, { data, pagination, ...this.costs() });
  }
}

/** A time as the API writes it, without the milliseconds. */
const written = (at: Date) => at.toISOString().replace(/\.\d+Z$/, 'Z');

/** An account as Get Users gives it. */
const listedUser = ([id, account]: [string, ListedAccount]) => ({
  id,
  login: account.login ?? `channel_${id}`,
  display_name: account.displayName ?? `Channel_${id}`,
  type: '',
  broadcaster_type: '',
  description: '',
  profile_image_url:
    account.avatarUrl ?? 'https://static-cdn.jtvnw.net/jtv_user_pictures/fixture-300x300.png',
  offline_image_url: '',
  view_count: 0,
  created_at: written(account.createdAt),
});

/** A video as Get Videos gives it: a broadcast that was kept. */
const listedVideo = (userId: string, at: Date) => ({
  id: String(at.getTime()),
  stream_id: null,
  user_id: userId,
  user_login: `channel_${userId}`,
  user_name: `Channel_${userId}`,
  title: 'Slow Sunday',
  description: '',
  created_at: written(at),
  published_at: written(at),
  url: `https://www.twitch.tv/videos/${at.getTime()}`,
  viewable: 'public',
  type: 'archive',
  duration: '3h8m33s',
});

/** A stream as the API lists it. */
const listedStream = ([userId, stream]: [string, ListedStream]) => ({
  id: stream.id,
  user_id: userId,
  user_login: `channel_${userId}`,
  user_name: `Channel_${userId}`,
  game_id: stream.gameId,
  game_name: stream.gameName,
  type: 'live',
  title: stream.title,
  viewer_count: stream.viewers ?? 12,
  started_at: written(stream.startedAt),
  language: 'en',
  thumbnail_url: 'https://static-cdn.jtvnw.net/previews-ttv/fixture-{width}x{height}.jpg',
  tag_ids: [],
  tags: [],
  is_mature: false,
});

/** A game's category as Get Games gives it. */
const listedCategory = ({ categoryId, name, igdbId }: ListedGame) => ({
  id: categoryId,
  name,
  box_art_url: `https://static-cdn.jtvnw.net/ttv-boxart/${categoryId}-{width}x{height}.jpg`,
  igdb_id: igdbId === null ? '' : String(igdbId),
});

/** A game's entry as IGDB gives it, for the fields we ask for. */
const igdbGame = ({ igdbId, name, released, developer }: ListedGame) => ({
  id: igdbId,
  name,
  ...(released ? { first_release_date: released.getTime() / 1000 } : {}),
  ...(developer
    ? { involved_companies: [{ id: 1, company: { id: 2, name: developer }, developer: true }] }
    : {}),
});

/** A subscription as the API shows it: never its secret. */
const listed = ({ callback, secret: _secret, ...rest }: KeptSubscription) => ({
  ...rest,
  created_at: '2026-12-10T20:29:44Z',
  transport: { method: 'webhook', callback },
});
