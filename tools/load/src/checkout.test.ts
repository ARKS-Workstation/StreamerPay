import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { SESSION_COOKIE_NAME, serializeCodeCookie } from '@sp/domain';
import { afterEach, describe, expect, it } from 'vitest';

import { loadCheckouts, STEPS } from './checkout';
import type { CheckoutMeasure } from './targets';

/** What a page of the small shop below answers instead, by its path. */
type Broken = (path: string, response: ServerResponse) => boolean;

describe('the checkout load test (plan 15, Launch gate)', () => {
  let server: Server | undefined;
  afterEach(() => new Promise<void>((done) => (server ? server.close(() => done()) : done())));

  /** A shop with the pages of a checkout, which notes what each buyer sent. */
  async function shop(broken: Broken = () => false) {
    const seen: { method: string; path: string; cookie: string; address: string; body: string }[] =
      [];
    const answer = async (request: IncomingMessage, response: ServerResponse) => {
      let body = '';
      for await (const chunk of request) body += String(chunk);
      const { method = '', url: path = '', headers } = request;
      const address = String(headers['x-load-address']);
      seen.push({ method, path, cookie: headers.cookie ?? '', address, body });
      if (broken(path, response)) return;
      const code = new URL(path, 'http://shop').searchParams.get('code');
      if (code) {
        const cookie = serializeCodeCookie({ code, source: 'link', tag: null }, 600);
        return response.writeHead(200, { 'set-cookie': cookie }).end('A game');
      }
      if (path.endsWith('/pay')) {
        const go = path.replace(/pay$/, 'go');
        return response.writeHead(303, { location: go, 'set-cookie': 'device=d1; Path=/' }).end();
      }
      if (path.endsWith('/go'))
        return response.end('<a href="http://stripe/c/pay/cs_test_a1">Go</a>');
      if (path.endsWith('/thank-you')) return response.end('<section data-checkout-step="paid">');
      const [, held = ''] = /__Host-sp_code=([A-Z0-9_]+)/.exec(headers.cookie ?? '') ?? [];
      const fields = { price: '2699', code: held, texts: '1.0 1.0' };
      response.end(
        Object.entries(fields)
          .map(([name, value]) => `<input type="hidden" name="${name}" value="${value}"/>`)
          .join(''),
      );
    };
    const made = createServer((request, response) => void answer(request, response));
    server = made;
    await new Promise<void>((done) => made.listen(0, '127.0.0.1', done));
    return { origin: `http://127.0.0.1:${(made.address() as AddressInfo).port}`, seen };
  }

  /** Two buyers at a time, four in all. */
  async function load(broken?: Broken) {
    const { origin, seen } = await shop(broken);
    const pages: string[] = [];
    const times: [CheckoutMeasure, number][] = [];
    const result = await loadCheckouts({
      ...{ origin, addressHeader: 'x-load-address', atOnce: 2, pace: 20 },
      ...{ games: ['horror', 'cozy'], codes: ['MAYA', 'CLEO', 'ROBIN'] },
      buyers: [1, 2, 3, 4].map((nth) => ({ session: `session${nth}`, address: `10.0.0.${nth}` })),
      pay: async (page) => void pages.push(page),
      took: (what, milliseconds) => void times.push([what, milliseconds]),
    });
    return { result, seen, pages, times };
  }

  it('takes each buyer through every page, with what their browser has by then', async () => {
    const { result, seen, pages, times } = await load();
    expect(result).toMatchObject({ requests: 20, errors: [] });
    expect(pages).toEqual(Array.from({ length: 4 }, () => 'cs_test_a1'));
    for (const step of STEPS) {
      expect(
        times.filter(([what]) => what === step),
        step,
      ).toHaveLength(4);
    }
    const first = seen.filter(({ address }) => address === '10.0.0.1');
    expect(first.map(({ method, path }) => `${method} ${path}`)).toEqual([
      ...['GET /games/horror?code=MAYA', 'GET /checkout/horror', 'POST /checkout/horror/pay'],
      ...['GET /checkout/horror/go', 'GET /checkout/horror/thank-you'],
    ]);
    expect(first[0]?.cookie).toBe(`${SESSION_COOKIE_NAME}=session1`);
    expect(first[3]?.cookie).toContain('device=d1');
    expect(Object.fromEntries(new URLSearchParams(first[2]?.body))).toEqual({
      ...{ price: '2699', code: 'MAYA', texts: '1.0 1.0', lives: 'elsewhere' },
    });
  }, 30_000);

  it('notices a page that fails, one that lacks something, and goes on with the next buyer', async () => {
    let refused = 0;
    const { result, pages } = await load((path, response) => {
      if (!path.endsWith('/pay') || (refused += 1) > 1) return false;
      response.writeHead(500).end('no');
      return true;
    });
    expect(result.errors).toEqual(['continue to payment: it answered 500, not 303']);
    expect(pages.length).toBeLessThan(5);

    const { result: other } = await load((path, response) => {
      if (!path.endsWith('/go')) return false;
      response.end('Something went wrong');
      return true;
    });
    expect(new Set(other.errors)).toEqual(
      new Set(['on to Stripe: it does not lead to a payment page']),
    );

    // The page after the payment has to know of it.
    const { result: unsure } = await load((path, response) => {
      if (!path.endsWith('/thank-you')) return false;
      response.end('<section data-checkout-step="confirming">');
      return true;
    });
    expect(unsure.errors).toHaveLength(4);
    expect(new Set(unsure.errors)).toEqual(
      new Set(['back from Stripe: it does not say that the game is theirs']),
    );
  }, 60_000);
});
