import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';

import { test as base } from '@playwright/test';
import { OVERLAY_ANSWER_SECONDS } from '@sp/config';
import {
  createRateLimiter,
  createSwitchReader,
  migrate,
  overlayAddressToken,
  renewOverlayAddress,
  settleOrder,
} from '@sp/db';
import { seedOrder } from '@sp/db/fixtures';
import { generateKeyEntry, overlayUrl, parseKeyring } from '@sp/domain';
import { overlayPage } from '@sp/overlay/page';
import { startThrowawayCluster } from '@sp/testing/cluster';
import postgres from 'postgres';

import { overlayRoutes } from '../../src/overlay';
import { buildServer, type ApiServer } from '../../src/server';

/** A streamer with a code, and the address for OBS that their dashboard gives them. */
export interface Streamer {
  userId: string;
  creatorId: string;
  code: string;
  url: string;
  token: string;
}

const quiet = { onnotice: () => undefined };

function withDatabase(url: string, database: string): string {
  const next = new URL(url);
  next.pathname = `/${database}`;
  return next.toString();
}

/**
 * The api keeps what it says about a streamer for a second. In a test the page's own time passes much
 * faster than that, so whoever changes something waits until the api has seen it.
 */
const seen = () =>
  new Promise((resolve) => setTimeout(resolve, OVERLAY_ANSWER_SECONDS * 1000 + 50));

/** The api as it runs, on a database of its own, for a browser to open. It can go away and return. */
export class LiveApi {
  /** Everything it logged, at its most talkative. */
  readonly lines: string[] = [];
  /** Everybody whose address was ever given out. */
  readonly streamers: Streamer[] = [];
  readonly #sealing = parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS');
  #running: { app: ApiServer; sql: postgres.Sql } | null = null;
  #port = 0;

  constructor(
    /** The database, as its owner. */
    readonly sql: postgres.Sql,
    private readonly databaseUrl: string,
  ) {}

  get origin(): string {
    return `http://localhost:${this.#port}`;
  }

  /** Starts it: on any port at first, and on the same one whenever it comes back. */
  async start(): Promise<void> {
    const sql = postgres(this.databaseUrl, {
      ...quiet,
      ...{ max: 5, prepare: false, connection: { options: '-c role=sp_app' } },
    });
    const logStream = new Writable({
      write: (chunk: Buffer, _encoding, done) => {
        this.lines.push(chunk.toString());
        done();
      },
    });
    const app = buildServer({
      logLevel: 'trace',
      logStream,
      rateLimiter: createRateLimiter(sql, () => 'a'.repeat(64)),
      switches: createSwitchReader(sql),
      overlay: overlayRoutes({ sql, sealing: this.#sealing, page: overlayPage }),
    });
    await app.listen({ port: this.#port, host: 'localhost' });
    const address = app.server.address();
    if (address && typeof address === 'object') this.#port = address.port;
    this.#running = { app, sql };
  }

  /** Stops it. Whoever asks meanwhile finds nobody there. */
  async stop(): Promise<void> {
    const running = this.#running;
    this.#running = null;
    running?.app.server.closeAllConnections();
    await running?.app.close();
    await running?.sql.end({ timeout: 5 });
  }

  async streamer(code = `MAYA_${this.streamers.length + 1}`): Promise<Streamer> {
    const email = `${code.toLowerCase()}@example.test`;
    const [creator] = await this.sql<{ id: string; userId: string }[]>`
      WITH person AS (
        INSERT INTO users (email, email_normalized)
        VALUES (${email}, ${email}) RETURNING id
      ), creator AS (
        INSERT INTO creators (user_id, handle) SELECT id, ${code.toLowerCase()} FROM person
        RETURNING id, user_id
      ), code AS (
        INSERT INTO creator_codes (creator_id, code, is_primary) SELECT id, ${code}, true FROM creator
      )
      SELECT id, user_id AS "userId" FROM creator
    `;
    const { id: creatorId = '', userId = '' } = creator ?? {};
    const address = { creatorId, sealing: this.#sealing, now: new Date() };
    const token = (await overlayAddressToken(this.sql, address)) ?? '';
    const made = { userId, creatorId, code, token, url: overlayUrl(this.origin, token) };
    this.streamers.push(made);
    return made;
  }

  /** Something that an overlay has an alert for: a sale of the horror game, unless told otherwise. */
  async event(
    { creatorId }: Streamer,
    { game = 'horror', kind = 'sale', test = false, times = 1 } = {},
  ): Promise<void> {
    for (let i = 0; i < times; i += 1) {
      await this.sql`
        INSERT INTO sale_events (creator_id, game_id, kind, is_test)
        SELECT ${creatorId}, id, ${kind}, ${test} FROM games WHERE slug = ${game}
      `;
    }
    await seen();
  }

  /**
   * Somebody pays for the horror game with the streamer's code, and the sale is settled as the worker
   * does it. `own` is the streamer themselves.
   */
  async sells({ code, userId }: Streamer, { own = false } = {}): Promise<string | null> {
    if (!this.#running) throw new Error('the api is not there');
    const { orderId } = await seedOrder(this.sql, {
      ...{ code, attribution: null },
      ...(own ? { buyer: { userId } } : {}),
    });
    const { attributed } = await settleOrder(
      { sql: this.#running.sql, clock: () => new Date() },
      orderId,
      null,
    );
    await seen();
    return attributed;
  }

  /** What the streamer sets in the dashboard. */
  async set({ creatorId }: Streamer, change: Record<string, string | boolean>): Promise<void> {
    await this.sql`
      INSERT INTO overlay_settings ${this.sql({ creator_id: creatorId, ...change })}
      ON CONFLICT (creator_id) DO UPDATE
      SET ${this.sql(change)}, version = overlay_settings.version + 1
    `;
    await seen();
  }

  /** What "Regenerate URL" does. Gives the new address. */
  async renew({ creatorId }: Streamer): Promise<string> {
    const address = { creatorId, sealing: this.#sealing, now: new Date() };
    const token = await renewOverlayAddress(this.sql, address);
    await seen();
    return overlayUrl(this.origin, token);
  }
}

/** Playwright's `test` with a running api, one for each worker. */
export const test = base.extend<object, { api: LiveApi }>({
  api: [
    // eslint-disable-next-line no-empty-pattern
    async ({}, use) => {
      // CI has a database server; elsewhere one is made for the run.
      const external = process.env.DATABASE_URL;
      const cluster = external ? null : await startThrowawayCluster();
      const adminUrl = external ?? cluster?.adminUrl ?? '';
      const admin = postgres(adminUrl, { ...quiet, max: 1 });
      const database = `sp_overlay_${randomUUID().replaceAll('-', '')}`;
      await admin.unsafe(`CREATE DATABASE "${database}" TEMPLATE template0`);
      const url = withDatabase(adminUrl, database);
      await migrate(url);
      const sql = postgres(url, { ...quiet, max: 2 });
      const api = new LiveApi(sql, url);
      await api.start();
      await use(api);
      await api.stop();
      await sql.end({ timeout: 5 });
      if (!cluster) await admin.unsafe(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
      await admin.end({ timeout: 5 });
      await cluster?.stop();
    },
    { scope: 'worker', timeout: 120_000 },
  ],
});
export { expect } from '@playwright/test';
