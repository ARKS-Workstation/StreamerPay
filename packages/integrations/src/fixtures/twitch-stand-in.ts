import { randomUUID } from 'node:crypto';

import type { TwitchHelixSettings } from '../twitch-helix';

/**
 * Twitch's API as a small world in memory, for tests only: it keeps the subscriptions it is asked
 * to make and answers as Helix documents, so a test drives the real client (`twitchHelix`) against
 * it and looks at what Twitch would now hold. No real account is in it.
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
  /** Every Helix call in order, such as `POST eventsub/subscriptions`. */
  readonly calls: string[] = [];
  /** How many subscriptions it takes before it says the limit is reached. */
  maxTotal = Number.POSITIVE_INFINITY;
  /** Whether a 409 names the subscription that is there already. */
  namesExisting = true;
  private readonly failures: { status: number; matches: RegExp }[] = [];

  /** Settings for `twitchHelix` that reach this stand-in, and never wait. */
  readonly settings: TwitchHelixSettings = {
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
      case 'POST eventsub/subscriptions':
        return this.create(JSON.parse(String(init.body)) as Record<string, unknown>);
      case 'GET eventsub/subscriptions': {
        const user = url.searchParams.get('user_id');
        const all = [...this.subscriptions.values()].filter(
          (one) => user === null || Object.values(one.condition).includes(user),
        );
        return this.page(url, all.map(listed));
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

/** A subscription as the API shows it: never its secret. */
const listed = ({ callback, secret: _secret, ...rest }: KeptSubscription) => ({
  ...rest,
  created_at: '2026-12-10T20:29:44Z',
  transport: { method: 'webhook', callback },
});
