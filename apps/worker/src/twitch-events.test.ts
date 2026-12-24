import { Writable } from 'node:stream';

import { migrate, storeProviderEvent } from '@sp/db';
import { createLogger } from '@sp/domain';
import { storedTwitchEvent, type TwitchEvent } from '@sp/integrations';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import type { PgBoss } from 'pg-boss';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { enqueue, registerJobs, type JobContext } from './jobs';
import { createBoss } from './queue';
import { twitchEventJob, twitchEventPruneJob, type TwitchEventHandlers } from './twitch-events';

const NOW = new Date('2026-12-24T18:05:00Z');
const USER = '141981764';

describe('handling stored Twitch events (plan 3.3, 10.6)', () => {
  const db = useTestDatabase();
  let sql: postgres.Sql;
  const lines: string[] = [];
  const log = createLogger(
    { level: 'info' },
    new Writable({
      write(chunk: Buffer, _encoding, done) {
        lines.push(chunk.toString());
        done();
      },
    }),
  );
  const context = { log, requestId: 'req_from_twitch' } as unknown as JobContext;
  const requeued: unknown[][] = [];

  beforeAll(async () => {
    await migrate(db.url);
    sql = postgres(db.url, {
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  }, DATABASE_HOOK_TIMEOUT_MS);

  afterAll(async () => {
    await sql?.end({ timeout: 5 });
  });

  beforeEach(async () => {
    lines.length = 0;
    requeued.length = 0;
    await db.sql`DELETE FROM provider_events`;
  });

  const store = (eventId: string, event: TwitchEvent, now = NOW) =>
    storeProviderEvent(sql, {
      provider: 'twitch',
      eventId,
      type: event.type,
      payload: storedTwitchEvent(event),
      now,
    });
  const online: TwitchEvent = { type: 'stream.online', userId: USER, startedAt: NOW, at: NOW };
  const again: Parameters<typeof twitchEventJob>[0]['again'] = async (...queued) => {
    requeued.push(queued);
  };
  const run = (eventId: string, handlers: TwitchEventHandlers) =>
    twitchEventJob({ sql, handlers, again, clock: () => NOW }).handler({ eventId }, context);
  const read = async (eventId: string) => {
    const [row] = await db.sql<{ payload: object; processed_at: Date | null }[]>`
      SELECT payload, processed_at FROM provider_events WHERE event_id = ${eventId}
    `;
    return row;
  };

  it('gives an event to its handler once, then empties it', async () => {
    const seen: TwitchEvent[] = [];
    const handlers: TwitchEventHandlers = {
      'stream.online': async (event) => {
        seen.push(event);
        return 'live';
      },
    };
    await store('msg-1', online);
    await run('msg-1', handlers);
    expect(seen).toEqual([online]);
    expect(await read('msg-1')).toEqual({ payload: {}, processed_at: NOW });
    // Queued twice, or for an event that is gone: nothing happens.
    await run('msg-1', handlers);
    await run('msg-none', handlers);
    expect(seen).toHaveLength(1);
    // The log says what was done, and not about whom.
    expect(lines.join('')).toContain('"outcome":"live"');
    expect(lines.join('')).not.toContain(USER);
  });

  it('keeps an event whose handler failed, for the next try', async () => {
    await store('msg-2', online);
    await expect(
      run('msg-2', {
        'stream.online': async () => {
          throw new Error('Twitch is away');
        },
      }),
    ).rejects.toThrow('Twitch is away');
    expect(await read('msg-2')).toEqual({ payload: storedTwitchEvent(online), processed_at: null });
    await run('msg-2', { 'stream.online': async () => 'live' });
    expect((await read('msg-2'))?.processed_at).toEqual(NOW);
  });

  it('looks again later when a handler asks for it, and keeps the event until then', async () => {
    await store('msg-7', online);
    await run('msg-7', { 'stream.online': async () => ({ again: 45, why: 'not listed yet' }) });
    expect(requeued).toEqual([[{ eventId: 'msg-7' }, 'req_from_twitch', 45]]);
    expect(await read('msg-7')).toEqual({ payload: storedTwitchEvent(online), processed_at: null });
    expect(lines.join('')).toContain('not listed yet');
  });

  it('is done with an event nobody handles, or that cannot be read', async () => {
    await store('msg-3', { type: 'user.authorization.revoke', userId: USER, at: NOW });
    await run('msg-3', {});
    await storeProviderEvent(sql, {
      provider: 'twitch',
      eventId: 'msg-4',
      type: 'channel.follow',
      payload: { broadcaster_user_id: USER },
      now: NOW,
    });
    await run('msg-4', {});
    for (const eventId of ['msg-3', 'msg-4']) {
      expect(await read(eventId)).toEqual({ payload: {}, processed_at: NOW });
    }
  });

  it('deletes day-old events hourly', async () => {
    await store('msg-5', online, new Date(NOW.getTime() - 25 * 3_600_000));
    await store('msg-6', online);
    const prune = twitchEventPruneJob(sql, () => NOW);
    expect(prune.cron).toBe('27 * * * *');
    await prune.handler({}, context);
    expect(await read('msg-5')).toBeUndefined();
    expect(await read('msg-6')).toBeDefined();
    expect(lines.join('')).toContain('"unhandled":1');
  });

  describe('from the queue', () => {
    let boss: PgBoss;

    beforeAll(async () => {
      boss = createBoss(db.url, { pgOptions: '-c role=sp_app' });
      await boss.start();
    }, DATABASE_HOOK_TIMEOUT_MS);

    afterAll(async () => {
      await boss?.stop({ graceful: false });
    });

    it('takes several at once, since streams start on the hour', async () => {
      let running = 0;
      let most = 0;
      let done = 0;
      const job = twitchEventJob({
        sql,
        again,
        handlers: {
          'stream.online': async () => {
            running += 1;
            most = Math.max(most, running);
            // Held until the others have come too, or it is clear that they will not.
            const start = Date.now();
            while (most < 4 && Date.now() - start < 8_000) {
              await new Promise((resolve) => setTimeout(resolve, 20));
            }
            running -= 1;
            done += 1;
            return 'live';
          },
        },
      });
      await registerJobs(boss, [job as never], log, { pollingIntervalSeconds: 0.5 });
      for (let n = 0; n < 4; n += 1) {
        await store(`msg-q${n}`, online);
        await enqueue(boss, job, { eventId: `msg-q${n}` }, `req_twitch_${n}`);
      }
      await expect.poll(() => done, { timeout: 15_000 }).toBe(4);
      expect(most).toBe(4);
    }, 30_000);
  });
});
