import { migrate } from '@sp/db';
import { createLogger } from '@sp/domain';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';

import { activationCheckJob } from './activation';
import type { JobContext } from './jobs';

/**
 * The job that looks at the streams that have ended (plan 10.3). What a look finds is tested in
 * @sp/db, and a whole evening of them in `twitch-replay.test.ts`.
 */

const db = useTestDatabase();
const END = new Date('2026-12-24T20:00:00Z');
const minutes = (n: number) => new Date(END.getTime() + n * 60_000);
let sql: postgres.Sql;
let creatorId = '';
let codeId = '';
const lines: string[] = [];
const context = {
  log: createLogger({ level: 'info' }, { write: (line: string) => lines.push(line) }),
} as unknown as JobContext;

beforeAll(async () => {
  await migrate(db.url);
  const options = '-c role=sp_app';
  sql = postgres(db.url, { max: 2, connection: { options }, onnotice: () => undefined });
  const [row] = await db.sql<{ creatorId: string; codeId: string }[]>`
    WITH u AS (
      INSERT INTO users (email, email_normalized)
      VALUES ('mossyrook@example.test', 'mossyrook@example.test') RETURNING id
    ), c AS (
      INSERT INTO creators (user_id, handle) SELECT id, 'mossyrook' FROM u RETURNING id
    )
    INSERT INTO creator_codes (creator_id, code, is_primary) SELECT id, 'MOSSYROOK', true FROM c
    RETURNING creator_id AS "creatorId", id AS "codeId"
  `;
  ({ creatorId, codeId } = row ?? { creatorId, codeId });
}, DATABASE_HOOK_TIMEOUT_MS);
afterAll(async () => {
  await sql?.end({ timeout: 5 });
});
beforeEach(async () => {
  await db.sql`DELETE FROM streams`;
  await db.sql`DELETE FROM visits`;
  lines.length = 0;
});

/** A stream of ours that ended at `END`; its check is due. */
const ended = async (id: string, evidence: object) => {
  await db.sql`
    WITH s AS (
      INSERT INTO streams (creator_id, platform, platform_channel_id, platform_stream_id, title,
                           started_at, ended_at, evidence)
      VALUES (${creatorId}, 'twitch', '141980701', ${id}, 'Night one', ${minutes(-90)}, ${END},
              ${db.sql.json(evidence as postgres.JSONValue)}) RETURNING id
    )
    INSERT INTO stream_followups (stream_id, kind, due_at)
    SELECT id, 'activation_check', ${END} FROM s
  `;
};
const CATEGORY = { seen: [{ by: 'category', game: 'horror', at: minutes(-90).toISOString() }] };
const mail = {
  queue: { send: () => Promise.resolve('job') },
  origin: 'https://streamerpay.example',
};
const run = (minute: number) =>
  activationCheckJob({ sql, ...mail, clock: () => minutes(minute) }).handler({}, context);
const logged = () => lines.map((line) => JSON.parse(line) as Record<string, unknown>);

it('runs every minute and says how many streams it looked at, and nothing when none is due', async () => {
  expect(activationCheckJob({ sql, ...mail })).toMatchObject({
    ...{ name: 'activation-check', cron: '* * * * *', retryLimit: 0 },
  });
  await ended('9173518261', CATEGORY);
  await run(-1);
  expect(lines).toEqual([]);
  await run(1);
  await db.sql`INSERT INTO visits (code_id, occurred_at, from_viewer) VALUES (${codeId}, ${minutes(40)}, true)`;
  await run(20);
  await run(45);
  await run(46);
  expect(logged()).toEqual([
    expect.objectContaining({ looked: 1, working: 0, activated: 0 }),
    expect.objectContaining({ looked: 1, working: 1, activated: 1 }),
  ]);
  for (const word of ['9173518261', 'Night one', 'MOSSYROOK', creatorId]) {
    expect(lines.join('')).not.toContain(word);
  }
});

it('fails, so that the founders hear of it, when a stream cannot be looked at', async () => {
  await ended('9173518262', { seen: [{ by: 'category', at: 'no date' }] });
  await ended('9173518263', CATEGORY);
  await expect(run(1)).rejects.toThrow('a stream that ended could not be looked at');
  // The other one was looked at all the same.
  expect(logged()).toEqual([expect.objectContaining({ looked: 1, working: 0, activated: 0 })]);
});
