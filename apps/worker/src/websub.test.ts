import {
  createAlerter,
  forgetYouTubeChannel,
  migrate,
  watchYouTubeChannel,
  type Alerter,
  type Incident,
} from '@sp/db';
import { webSubHub, youTubeFeed } from '@sp/integrations';
import {
  HubStandIn,
  WEBSUB_CALLBACKS,
  WEBSUB_FIXTURE_SECRET as SECRET,
  webSubCall,
} from '@sp/integrations/fixtures';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { JobQueue } from '../../api/src/queue';
import { buildServer, type ApiServer } from '../../api/src/server';
import { youTubeWebhook } from '../../api/src/youtube-webhook';
import { syncWebSub, type WebSubDeps } from './websub';

const START = new Date('2026-12-24T18:00:00Z');
/** What Google's hub gives: 828,000 seconds, nine days and fourteen hours. */
const LEASE_HOURS = 230;

describe('keeping our WebSub subscriptions at the hub (plan 10.2, 3.8)', () => {
  const db = useTestDatabase();
  let sql: postgres.Sql;
  let api: ApiServer;
  let hub: HubStandIn;
  let alerter: Alerter;
  let told: Incident[];
  let now: Date;
  let deps: WebSubDeps;
  let made = 0;

  const pass = (hours: number) => {
    now = new Date(now.getTime() + hours * 3_600_000);
  };
  const clock = () => now;

  beforeAll(async () => {
    await migrate(db.url);
    sql = postgres(db.url, {
      max: 2,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    // The real callback: what the hub hears is what our api answers.
    api = buildServer({
      logLevel: 'silent',
      // No notice comes here, so nothing is queued.
      webhooks: youTubeWebhook({ sql, queue: {} as JobQueue, secret: SECRET, clock }),
    });
  }, DATABASE_HOOK_TIMEOUT_MS);

  afterAll(async () => {
    await api?.close();
    await sql?.end({ timeout: 5 });
  });

  beforeEach(async () => {
    await db.sql`DELETE FROM websub_subscriptions`;
    await db.sql`UPDATE alert_incidents SET notified_at = coalesce(notified_at, opened_at), cleared_at = greatest(opened_at, last_seen_at) WHERE cleared_at IS NULL`;
    hub = new HubStandIn();
    told = [];
    now = START;
    alerter = createAlerter(
      sql,
      async (incident) => {
        told.push(incident);
      },
      { clock },
    );
    deps = {
      sql,
      hub: webSubHub(hub.settings),
      alerter,
      callbacks: WEBSUB_CALLBACKS,
      secret: SECRET,
      clock,
    };
  });

  /** A creator whose YouTube channel is on the list. */
  const watch = async () => {
    made += 1;
    const channelId = `UC${`chan${made}`.padStart(22, 'q')}`;
    const email = `tuber${made}@example.test`;
    const [creator] = await db.sql<{ id: string }[]>`
      WITH u AS (
        INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
      )
      INSERT INTO creators (user_id, handle) SELECT id, ${`tuber${made}`} FROM u RETURNING id
    `;
    const creatorId = creator?.id ?? '';
    await sql.begin((tx) => watchYouTubeChannel(tx, { creatorId, channelId, now }));
    return channelId;
  };
  const rows = () => sql<
    {
      channel_id: string;
      confirmed_at: Date | null;
      lease_until: Date | null;
      attempts: number;
      next_attempt_at: Date;
      last_error: string | null;
    }[]
  >`
    SELECT channel_id, confirmed_at, lease_until, attempts, next_attempt_at, last_error
    FROM websub_subscriptions ORDER BY channel_id
  `;
  /** The hub calls back about everything it took, and drops what our api does not agree to. */
  const callBack = async () => {
    const agreed: string[] = [];
    for (const { mode, topic, callback } of hub.pending.splice(0)) {
      const channelId = new URL(topic).searchParams.get('channel_id') ?? '';
      const answer = await api.inject({
        method: 'GET',
        url: `${new URL(callback).pathname}?${webSubCall(mode, { channelId, challenge: 'yes' })}`,
      });
      if (answer.statusCode === 200 && answer.body === 'yes') agreed.push(`${mode} ${channelId}`);
    }
    return agreed;
  };

  it('asks for each channel’s uploads once, with an address and our secret', async () => {
    const [one, two] = [await watch(), await watch()];
    expect(await syncWebSub(deps)).toEqual({ asked: 2, ending: 0, failed: 0 });
    expect(hub.requests.map(({ topic }) => topic).sort()).toEqual(
      [one, two].map(youTubeFeed).sort(),
    );
    for (const request of hub.requests) {
      expect(request).toMatchObject({ mode: 'subscribe', secret: SECRET, leaseSeconds: 828_000 });
      expect(request.callback).toMatch(
        /^https:\/\/streamerpay\.example\/webhooks\/youtube\/[0-9a-f-]{36}$/,
      );
    }
    expect(hub.requests[0]?.callback).not.toBe(hub.requests[1]?.callback);
    expect((await callBack()).sort()).toEqual([`subscribe ${one}`, `subscribe ${two}`].sort());

    hub.clear();
    pass(1);
    expect(await syncWebSub(deps)).toEqual({ asked: 0, ending: 0, failed: 0 });
    expect(hub.requests).toEqual([]);
  });

  it('renews each lease when half of it is over, for as long as we watch', async () => {
    const channelId = await watch();
    await syncWebSub(deps);
    await callBack();
    // Three leases long: asked for at half of each, never before, and never without one.
    for (let round = 0; round < 6; round += 1) {
      hub.clear();
      pass(LEASE_HOURS / 2 - 0.1);
      await syncWebSub(deps);
      expect(hub.requests).toEqual([]);
      pass(0.1);
      expect(await syncWebSub(deps)).toEqual({ asked: 1, ending: 0, failed: 0 });
      expect(await callBack()).toEqual([`subscribe ${channelId}`]);
      const [row] = await rows();
      expect(row?.lease_until).toEqual(new Date(+now + LEASE_HOURS * 3_600_000));
    }
    expect(told).toEqual([]);
  });

  it('asks again when the hub accepts and then never calls back', async () => {
    await watch();
    await syncWebSub(deps);
    hub.clear();
    pass(9 / 60);
    await syncWebSub(deps);
    expect(hub.requests).toHaveLength(0);
    // After ten minutes, then ever less often, up to once an hour.
    const waits: number[] = [];
    let last = +START;
    for (let minute = 0; minute < 6 * 60; minute += 1) {
      pass(1 / 60);
      await syncWebSub(deps);
      if (hub.requests.length === 0) continue;
      hub.clear();
      waits.push(Math.round((+now - last) / 60_000));
      last = +now;
    }
    expect(waits.slice(0, 3)).toEqual([10, 10, 10]);
    expect(waits.at(-1)).toBe(60);
    expect(waits).toEqual([...waits].sort((a, b) => a - b));
  });

  it('alerts when a renewal keeps failing, once, and says when it is over', async () => {
    const channelId = await watch();
    await syncWebSub(deps);
    await callBack();
    pass(LEASE_HOURS / 2);
    hub.fail(503, 1000);
    expect(await syncWebSub(deps)).toEqual({ asked: 0, ending: 0, failed: 1 });
    expect((await rows())[0]).toMatchObject({
      attempts: 1,
      last_error: 'the hub answered 503: Error trying to confirm (callback)',
      next_attempt_at: new Date(+now + 60_000),
    });
    // For the first hour it is only tried again.
    for (let i = 0; i < 59; i += 1) {
      pass(1 / 60);
      await syncWebSub(deps);
    }
    expect(told).toEqual([]);
    for (let i = 0; i < 120; i += 1) {
      pass(1 / 60);
      await syncWebSub(deps);
    }
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({
      key: 'websub_renewal',
      title: expect.stringContaining('has not confirmed 1 of our subscriptions') as string,
      detail: {
        channels: 1,
        since: new Date(+START + (LEASE_HOURS / 2) * 3_600_000).toISOString(),
        firstLeaseEnds: new Date(+START + LEASE_HOURS * 3_600_000).toISOString(),
        lastError: expect.stringContaining('503') as string,
      },
    });
    // What an alert says goes out by email: neither a channel nor an address of ours is in it.
    expect(JSON.stringify(told)).not.toContain(channelId);
    expect(JSON.stringify(told)).not.toContain('/webhooks/');

    hub.recover();
    pass(1);
    expect(await syncWebSub(deps)).toMatchObject({ asked: 1, failed: 0 });
    expect(await alerter.open(['websub_'])).toHaveLength(1);
    await callBack();
    pass(1 / 60);
    await syncWebSub(deps);
    expect(await alerter.open(['websub_'])).toEqual([]);
  });

  it('says so when a new channel has never been confirmed', async () => {
    await watch();
    await syncWebSub(deps);
    pass(61 / 60);
    await syncWebSub(deps);
    expect(told).toHaveLength(1);
    expect(told[0]?.detail).toMatchObject({
      channels: 1,
      firstLeaseEnds: 'never had one',
      lastError: 'The hub never called us back, or our answer failed',
    });
  });

  it('asks for every subscription again after a new secret or address, once', async () => {
    const channels = [await watch(), await watch(), await watch()];
    await syncWebSub(deps);
    await callBack();
    hub.clear();
    pass(1);
    const renewed = { ...deps, secret: 'another-fixture-secret-for-tests-only' };
    expect(await syncWebSub(renewed)).toMatchObject({ asked: 3 });
    expect(new Set(hub.requests.map(({ secret }) => secret))).toEqual(new Set([renewed.secret]));
    // The same addresses, so the hub changes what it has instead of keeping both.
    expect(await callBack()).toHaveLength(channels.length);
    expect(await syncWebSub(renewed)).toMatchObject({ asked: 0 });
    const moved = { ...renewed, callbacks: 'https://streamerpay.gg/webhooks/youtube' };
    expect(await syncWebSub(moved)).toMatchObject({ asked: 3 });
  });

  it('asks the hub to end what nobody wants, and forgets it once it has', async () => {
    const [leaving, staying] = [await watch(), await watch()];
    await syncWebSub(deps);
    await callBack();
    hub.clear();
    await sql.begin((tx) => forgetYouTubeChannel(tx, { channelId: leaving, now }));
    expect(await syncWebSub(deps)).toEqual({ asked: 0, ending: 1, failed: 0 });
    expect(hub.requests).toMatchObject([{ mode: 'unsubscribe', secret: null }]);
    expect(await callBack()).toEqual([`unsubscribe ${leaving}`]);
    expect((await rows()).map((row) => row.channel_id)).toEqual([staying]);
  });

  it('forgets one whose end the hub never confirms when its lease is over, without an alert', async () => {
    const channelId = await watch();
    await syncWebSub(deps);
    await callBack();
    await sql.begin((tx) => forgetYouTubeChannel(tx, { channelId, now }));
    hub.fail(500, 10_000);
    for (let i = 0; i < 10; i += 1) {
      pass(LEASE_HOURS / 10 - 0.01);
      await syncWebSub(deps);
    }
    expect(await rows()).toHaveLength(1);
    pass(1);
    await syncWebSub(deps);
    expect(await rows()).toEqual([]);
    expect(told).toEqual([]);
  });

  it('stops after a few failures in a row, and leaves the rest for the next run', async () => {
    for (let i = 0; i < 20; i += 1) await watch();
    hub.fail(new TypeError('fetch failed'), 1000);
    const first = await syncWebSub(deps);
    expect(first.asked).toBe(0);
    // Those already asked when the third fails still count.
    expect(first.failed).toBeGreaterThanOrEqual(3);
    expect(first.failed).toBeLessThanOrEqual(7);
    hub.recover();
    const second = await syncWebSub(deps);
    expect(second).toEqual({ asked: 20 - first.failed, ending: 0, failed: 0 });
    pass(2 / 60);
    expect(await syncWebSub(deps)).toEqual({ asked: first.failed, ending: 0, failed: 0 });
  });

  it('starts nothing once it is told to stop or its time is up', async () => {
    await watch();
    await syncWebSub(deps, AbortSignal.abort());
    await syncWebSub({ ...deps, budgetMs: 0 });
    expect(hub.requests).toEqual([]);
    expect((await rows())[0]).toMatchObject({ attempts: 0 });
  });
});
