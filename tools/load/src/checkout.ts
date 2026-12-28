import { serializeCodeCookie, SESSION_COOKIE_NAME, type AppliedCode } from '@sp/domain';
import autocannon, { type Request } from 'autocannon';

import type { CheckoutMeasure } from './targets';

/**
 * Buyers who go through the checkout, one after another on each connection, as browsers do: from a
 * streamer's link to the game's page, the summary, "Continue to payment", our page that leads on to
 * Stripe's, and back. Each reads the page before and sends what it says, so a page that lacks
 * something is noticed, and not only one that does not answer (plan 6.1, 15).
 */

/** Somebody signed in, with everything their browser needs. */
export interface LoadBuyer {
  session: string;
  /** What the proxy in front of us says their address is. */
  address: string;
}

export interface CheckoutLoad {
  /** The web app, as people reach it. */
  origin: string;
  /** The header in which our proxy names an address (TRUSTED_PROXY_HEADER). */
  addressHeader: string;
  games: readonly string[];
  codes: readonly string[];
  /** As many as there are checkouts. */
  buyers: readonly LoadBuyer[];
  /** So many buyers are on their way at a time, each on a connection of their own. */
  atOnce: number;
  /** The pages that each of them opens in a second; one unless said. */
  pace?: number;
  /** The buyer is on Stripe's page. What they do there goes on beside the load. */
  pay: (page: string) => Promise<void>;
  /** A measurement, in milliseconds. */
  took: (what: CheckoutMeasure, milliseconds: number) => void;
}

export interface LoadResult {
  /** Requests that were answered. */
  requests: number;
  /** What went wrong, each in a sentence. */
  errors: string[];
  seconds: number;
}

/** One buyer's way, kept by their connection from one request to the next. */
interface Way {
  game?: string;
  code?: string;
  buyer?: LoadBuyer;
  cookies?: Record<string, string>;
  form?: string;
  /** Something was not as it should be: this buyer goes no further. */
  lost?: boolean;
}

/** The requests of one checkout, in their order. */
export const STEPS = [
  'the game’s page',
  'the summary',
  'continue to payment',
  'on to Stripe',
  'back from Stripe',
] as const satisfies readonly CheckoutMeasure[];

const hidden = (page: string, name: string): string | null =>
  new RegExp(`<input[^>]*name="${name}"[^>]*value="([^"]*)"`).exec(page)?.[1] ?? null;

/**
 * Sends the buyers through, and resolves when the last one is through and every payment has been
 * dealt with by `pay`.
 */
export async function loadCheckouts(load: CheckoutLoad): Promise<LoadResult> {
  const { origin, addressHeader, games, codes, buyers, atOnce, pace = 1, took } = load;
  const errors: string[] = [];
  const paying: Promise<void>[] = [];
  let begun = 0;
  /** Which step the answer that is read right now belongs to: they come one at a time. */
  let answered: CheckoutMeasure | null = null;

  const headers = ({ buyer, cookies }: Way): Record<string, string> => ({
    cookie: Object.entries(cookies ?? {})
      .map(([name, value]) => `${name}=${value}`)
      .join('; '),
    [addressHeader]: buyer?.address ?? '',
    accept: 'text/html',
  });
  /** A step: what is sent, what the answer has to be, and what is read in it. */
  const step = (
    name: (typeof STEPS)[number],
    send: (way: Way) => Pick<Request, 'method' | 'path' | 'body'>,
    status: number,
    read: (way: Way, body: string, location: string) => string | null,
  ): Request =>
    ({
      setupRequest: (request: Request, way: Way) => {
        // The next buyer takes this one's place.
        if (way.lost) return null;
        const { method = 'GET', path, body } = send(way);
        return Object.assign(request, {
          ...{ method, path, body },
          headers: {
            ...headers(way),
            ...(method === 'POST'
              ? { origin, 'content-type': 'application/x-www-form-urlencoded' }
              : {}),
          },
        });
      },
      onResponse: (got: number, body: string, way: Way, answer: Record<string, unknown>) => {
        answered = name;
        const said = Object.fromEntries(
          Object.entries(answer).map(([key, value]) => [key.toLowerCase(), value]),
        );
        const set = [said['set-cookie'] ?? []].flat() as string[];
        for (const cookie of set) {
          const [pair = ''] = cookie.split(';');
          const at = pair.indexOf('=');
          way.cookies = { ...way.cookies, [pair.slice(0, at)]: pair.slice(at + 1) };
        }
        const problem =
          got !== status
            ? `it answered ${got}, not ${status}`
            : read(way, body, String(said.location ?? ''));
        if (problem === null) return;
        way.lost = true;
        errors.push(`${name}: ${problem}`);
      },
    }) as unknown as Request;

  const begin = (way: Way): void => {
    const buyer = buyers[begun % buyers.length];
    const game = games[begun % games.length];
    const code = codes[begun % codes.length];
    begun += 1;
    if (!buyer || !game || !code) throw new Error('nobody is there to buy');
    Object.assign(way, { buyer, game, code, cookies: { [SESSION_COOKIE_NAME]: buyer.session } });
  };
  const requests = [
    step(
      STEPS[0],
      (way) => {
        begin(way);
        return { path: `/games/${way.game}?code=${way.code}` };
      },
      200,
      ({ cookies, code }) => {
        const applied: AppliedCode = { code: code ?? '', source: 'link', tag: null };
        const [pair = ''] = serializeCodeCookie(applied, 60).split(';');
        const [name = '', value] = pair.split('=');
        return cookies?.[name] === value ? null : 'the code of the link was not applied';
      },
    ),
    step(
      STEPS[1],
      ({ game }) => ({ path: `/checkout/${game}` }),
      200,
      (way, page) => {
        const [price, code, texts] = ['price', 'code', 'texts'].map((name) => hidden(page, name));
        if (!price || !code || code !== way.code || !texts) return 'it does not show the order';
        way.form = new URLSearchParams({ price, code, texts, lives: 'elsewhere' }).toString();
        return null;
      },
    ),
    step(
      STEPS[2],
      ({ game, form }) => ({ method: 'POST', path: `/checkout/${game}/pay`, body: form }),
      303,
      ({ game }, _page, location) =>
        location === `/checkout/${game}/go` ? null : `it leads to ${location}`,
    ),
    step(
      STEPS[3],
      ({ game }) => ({ path: `/checkout/${game}/go` }),
      200,
      (_way, page) => {
        const found = /\/c\/pay\/(cs_[A-Za-z0-9_]+)/.exec(page)?.[1];
        if (!found) return 'it does not lead to a payment page';
        paying.push(
          load.pay(found).catch((error: unknown) => {
            errors.push(`a payment: ${error instanceof Error ? error.message : String(error)}`);
          }),
        );
        return null;
      },
    ),
    step(
      STEPS[4],
      ({ game }) => ({ path: `/checkout/${game}/thank-you` }),
      200,
      // It has asked Stripe itself, so it knows of the payment before Stripe's message does its work.
      (_way, page) =>
        page.includes('data-checkout-step="paid"')
          ? null
          : 'it does not say that the game is theirs',
    ),
  ];

  const result = await new Promise<autocannon.Result>((resolve, reject) => {
    const run = autocannon(
      {
        ...{ url: origin, connections: atOnce, connectionRate: pace, requests, timeout: 30 },
        amount: Math.floor(buyers.length / atOnce) * atOnce * STEPS.length,
      },
      (error: unknown, done) => (error ? reject(error as Error) : resolve(done)),
    );
    run.on('response', (_client, _status, _bytes, milliseconds) => {
      if (answered) took(answered, milliseconds);
      answered = null;
    });
  });
  if (result.errors > 0) errors.push(`${result.errors} connections broke`);
  if (result.timeouts > 0) errors.push(`${result.timeouts} requests had no answer in 30 seconds`);
  await Promise.all(paying);
  return { requests: result.requests.total, errors, seconds: result.duration };
}
