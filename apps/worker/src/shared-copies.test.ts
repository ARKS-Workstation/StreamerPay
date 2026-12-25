import { randomUUID } from 'node:crypto';

import { MAX_ACTIVE_DEVICES, SHARED_COPY_DEVICES } from '@sp/config';
import { createAlerter, migrate, type Incident } from '@sp/db';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { sharedCopiesJob, watchSharedCopies } from './shared-copies';

const DAY = 86_400_000;
const NOW = new Date('2027-03-20T06:11:00Z');

const db = useTestDatabase();
let sql: postgres.Sql;
beforeAll(async () => {
  await migrate(db.url);
  sql = postgres(db.url, {
    max: 2,
    connection: { options: '-c role=sp_app' },
    onnotice: () => undefined,
  });
}, DATABASE_HOOK_TIMEOUT_MS);
afterAll(async () => {
  await sql?.end({ timeout: 5 });
});

it('tells the founders of a copy that is on more computers than one person has', async () => {
  const copy = async () => {
    const email = `${randomUUID()}@player.test`;
    const [made] = await db.sql<{ id: string; user_id: string }[]>`
      WITH person AS (
        INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id)
      INSERT INTO entitlements (user_id, game_id, kind)
      SELECT person.id, games.id, 'review' FROM person, games WHERE slug = 'horror'
      RETURNING id, user_id
    `;
    if (!made) throw new Error('no copy');
    return made;
  };
  /** Computers that got a licence token so many days ago. Two tokens of one are one. */
  const activated = async ({ id }: { id: string }, computers: number, daysAgo: number) => {
    const from = new Date(NOW.getTime() - daysAgo * DAY);
    const until = new Date(from.getTime() + 30 * DAY);
    for (let i = 0; i < computers; i += 1) {
      await db.sql`
        INSERT INTO licence_tokens (jti, kid, entitlement_id, install_id, issued_at, expires_at)
        SELECT gen_random_uuid(), 'k1', ${id}, ${randomUUID()}, ${from}, ${until}
        FROM generate_series(1, 2)
      `;
    }
  };
  const [shared, honest, long] = [await copy(), await copy(), await copy()];
  await activated(shared, SHARED_COPY_DEVICES + 1, 1);
  await activated(honest, SHARED_COPY_DEVICES, 1);
  // Many in the end, and never at the same time.
  for (const daysAgo of [40, 80, 120]) await activated(long, MAX_ACTIVE_DEVICES, daysAgo);

  const told: Incident[] = [];
  const alerter = createAlerter(sql, async (incident) => void told.push(incident), {
    clock: () => NOW,
  });
  const run = (now = NOW) =>
    watchSharedCopies({ sql, alerter, origin: 'https://sp.example', clock: () => now });
  const key = `shared_copy:${shared.id}`;
  expect(await run()).toMatchObject({ told: [key], cleared: [] });
  expect(told).toHaveLength(1);
  expect(told[0]).toMatchObject({
    title: expect.stringMatching(/^A copy of .+ is on 7 computers$/) as string,
    detail: { person: `https://sp.example/console/messages/people/${shared.user_id}` },
  });
  // Once is enough, until their tokens have run out.
  expect(await run()).toMatchObject({ told: [], cleared: [] });
  expect(await run(new Date(NOW.getTime() + 29 * DAY))).toMatchObject({ cleared: [key] });
  expect(told).toHaveLength(1);

  // A copy that a founder has ended by then is nobody's problem.
  await activated(honest, 1, 0);
  await db.sql`
    UPDATE entitlements SET status = 'revoked', revoked_at = ${NOW} WHERE id = ${honest.id}
  `;
  expect((await run()).told).toEqual([key]);
  expect(sharedCopiesJob({ sql, alerter, origin: 'https://sp.example' })).toMatchObject({
    ...{ name: 'shared-copies', cron: '11 6 * * *' },
  });
});
