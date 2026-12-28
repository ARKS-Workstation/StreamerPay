import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { text } from 'node:stream/consumers';

import { migrate } from '@sp/db';
import { generateKeyEntry, parseKeyring, readOverlayToken } from '@sp/domain';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import { loadOverlays } from './overlays';
import { measured, missed } from './targets';

describe('the overlay load test (plan 15, Launch gate)', { timeout: 60_000 }, () => {
  const db = useTestDatabase();
  const sealing = parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS');
  let server: Server | undefined;
  beforeAll(() => migrate(db.url), DATABASE_HOOK_TIMEOUT_MS);
  afterEach(async () => {
    server?.closeAllConnections();
    await new Promise((closed) => server?.close(closed));
    // Some of what goes with them is never deleted otherwise.
    await db.sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`TRUNCATE users CASCADE`;
    });
  });

  type Mistake = 'loses every second sale' | 'says everything again' | 'fails now and then';
  /** Answers like the api, from the same rows, and makes a mistake if it is told to. */
  async function standIn(mistake?: Mistake): Promise<string> {
    let asked = 0;
    const answer = async (request: IncomingMessage): Promise<[status: number, body: unknown]> => {
      const url = new URL(request.url ?? '/', 'http://localhost');
      if (url.pathname === '/o') return [200, 'the page'];
      if (url.pathname === '/o/ticket') {
        const shown = JSON.parse(await text(request)) as { token?: string; ticket?: string };
        const layout = { alert: 'top_center', counter: 'top_right', calm: false, version: 0 };
        return [200, { ticket: shown.token ?? shown.ticket, renew_after: 900, layout }];
      }
      const [, code] = /^\/chat\/(\w+)\/code$/.exec(url.pathname) ?? [];
      if (code) return [200, `Use code ${code}`];
      asked += 1;
      if (mistake === 'fails now and then' && asked % 7 === 0) return [500, 'broken'];
      const token = request.headers.authorization?.replace('Bearer ', '') ?? '';
      const [streamer] = await db.sql<{ id: string; code: string; events: number[] }[]>`
        SELECT t.creator_id AS id, k.code,
          (SELECT coalesce(array_agg(number ORDER BY number), '{}') FROM sale_events e
           WHERE e.creator_id = t.creator_id) AS events
        FROM overlay_tokens t JOIN creator_codes k ON k.creator_id = t.creator_id
        WHERE t.id = ${readOverlayToken(token)?.id ?? ''}
      `;
      const { events = [], code: own = '' } = streamer ?? {};
      const last = events.at(-1) ?? 0;
      const since = Number((url.searchParams.get('since') ?? `c${last}`).slice(1));
      const from = mistake === 'says everything again' ? 0 : since;
      const lost = (number: number) => mistake === 'loses every second sale' && number % 2 === 0;
      const count = events.filter((number) => number > from && !lost(number)).length;
      return [
        200,
        {
          ...{ cursor: `c${last}`, code: own, layout: 0 },
          alerts: count > 0 ? [{ kind: 'sale', game: 'Horror game', count, test: false }] : [],
          counter: { kind: 'stream', value: events.filter((number) => !lost(number)).length },
        },
      ];
    };
    const made = createServer((request, response) => {
      void answer(request).then(([status, body]) => {
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(typeof body === 'string' ? body : JSON.stringify(body));
      });
    });
    server = made;
    await new Promise<void>((ready) => made.listen(0, '127.0.0.1', ready));
    return `http://127.0.0.1:${(made.address() as AddressInfo).port}`;
  }

  /** 3 seconds of sales unless said. */
  const load = async (mistake?: Mistake, minutes = 0.05) => {
    const said: string[] = [];
    const problems = await loadOverlays(
      { api: await standIn(mistake), sql: db.sql, sealing, errors: [] },
      {
        ...{ overlays: 4, within: 0.1, minutes, sales: 240, patience: 7 },
        say: (line) => said.push(line),
      },
    );
    return { said, problems };
  };

  it('has nothing to say against an api that shows every sale once', async () => {
    const { problems, said } = await load();
    expect(problems).toEqual([]);
    expect(said[0]).toBe('4 overlays open within 0.1 s, and stay for 0.05 minutes');
    // 4 sales a second.
    expect(said.join('\n')).toMatch(/answers to what is new, .* and 1[12] sales/);
  });

  it.each([
    ['loses every second sale', 0.05, /^\d+ of 1[12] sales were never on the stream$/],
    // An overlay asks every 5 seconds, so people must still buy after it has shown something.
    ['says everything again', 0.11, /^an alert came for no sale, or for the second time/],
    ['fails now and then', 0.05, /^what is new answered 500: broken/],
  ] as const)('notices an api that %s', async (mistake, minutes, problem) => {
    const { problems } = await load(mistake, minutes);
    expect(problems.filter((one) => problem.test(one))).toHaveLength(1);
  });

  it('says what was too slow, and that nothing was measured', () => {
    const target = { p95: 50, p99: 100 };
    const times = Array.from({ length: 100 }, (_, nth) => nth + 1);
    expect(measured(times)).toEqual({ count: 100, p50: 50, p95: 95, p99: 99, max: 100 });
    expect(missed('the page', measured(times), target)).toEqual([
      'the page: p95 is 95 ms, and may be 50 ms',
    ]);
    expect(missed('the page', measured([10]), target)).toEqual([]);
    expect(missed('the page', measured([]), target)).toEqual(['the page: nothing was measured']);
  });
});
