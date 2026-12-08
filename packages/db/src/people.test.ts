import { useTestDatabase } from '@sp/testing';
import { beforeAll, describe, expect, it } from 'vitest';

import { migrate } from './migrate.js';
import { asApp, seedCreator } from './test-helpers.js';

describe('people, creators, channels and codes (plan 4.1, 4.2)', () => {
  const db = useTestDatabase();

  beforeAll(async () => {
    await migrate(db.url);
  });

  it('creates every table', async () => {
    const rows = await db.sql<{ tablename: string }[]>`
      SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename
    `;
    expect(rows.map((r) => r.tablename)).toEqual(
      expect.arrayContaining([
        'channels',
        'creator_codes',
        'creators',
        'oauth_identities',
        'sessions',
        'terms_acceptances',
        'users',
      ]),
    );
  });

  it('keeps no OAuth token columns', async () => {
    const columns = await db.sql<{ column_name: string }[]>`
      SELECT column_name FROM information_schema.columns WHERE table_name = 'oauth_identities'
    `;
    expect(columns.map((c) => c.column_name).filter((c) => c.includes('token'))).toEqual([]);
  });

  it('generates time-ordered UUIDv7 primary keys', async () => {
    const ids = await db.sql<
      { id: string }[]
    >`SELECT uuidv7()::text AS id FROM generate_series(1, 200)`;
    for (const { id } of ids)
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('allows one live account per normalized email', async () => {
    await db.sql`INSERT INTO users (email, email_normalized) VALUES ('a.b+x@gmail.com', 'ab@gmail.com')`;
    await expect(
      db.sql`INSERT INTO users (email, email_normalized) VALUES ('ab@gmail.com', 'ab@gmail.com')`,
    ).rejects.toThrow(/users_email_normalized_live/);
    await db.sql`UPDATE users SET deleted_at = now() WHERE email = 'a.b+x@gmail.com'`;
    await db.sql`INSERT INTO users (email, email_normalized) VALUES ('ab@gmail.com', 'ab@gmail.com')`;
  });

  describe('creator codes (T8, P13)', () => {
    it('are unique regardless of case and stored in capitals', async () => {
      const { creatorId } = await seedCreator(db.sql, 'maya');
      const other = await seedCreator(db.sql, 'other');
      const [stored] = await db.sql<{ code: string }[]>`
        INSERT INTO creator_codes (code, creator_id, is_primary) VALUES ('Maya', ${creatorId}, true)
        RETURNING code
      `;
      expect(stored?.code).toBe('MAYA');
      await expect(
        db.sql`INSERT INTO creator_codes (code, creator_id) VALUES ('maya', ${other.creatorId})`,
      ).rejects.toThrow(/creator_codes_code_ci/);
      await expect(
        db.sql`INSERT INTO creator_codes (code, creator_id) VALUES ('MAYA', ${other.creatorId})`,
      ).rejects.toThrow(/creator_codes_code_ci/);
    });

    it('reject codes outside capitals, digits and underscore, 3-20 characters', async () => {
      const { creatorId } = await seedCreator(db.sql, 'formats');
      for (const bad of ['AB', 'MAYA-1', 'MAYA STREAMS', 'A'.repeat(21), 'MÄYA', '', 'MAYA!']) {
        await expect(
          db.sql`INSERT INTO creator_codes (code, creator_id) VALUES (${bad}, ${creatorId})`,
        ).rejects.toThrow(/creator_codes_code_check/);
      }
      for (const good of ['ABC', 'MAYA_2', 'X'.repeat(20)]) {
        await db.sql`INSERT INTO creator_codes (code, creator_id) VALUES (${good}, ${creatorId})`;
      }
    });

    it('can never be deleted, even by the owner', async () => {
      const { creatorId } = await seedCreator(db.sql, 'keeper');
      await db.sql`INSERT INTO creator_codes (code, creator_id) VALUES ('KEEPER', ${creatorId})`;
      await expect(db.sql`DELETE FROM creator_codes WHERE code = 'KEEPER'`).rejects.toThrow(
        /cannot be deleted/,
      );
      await expect(db.sql`TRUNCATE creator_codes`).rejects.toThrow(/cannot be deleted|foreign key/);
      await expect(
        asApp(db.sql, (tx) => tx`DELETE FROM creator_codes WHERE code = 'KEEPER'`),
      ).rejects.toThrow(/permission denied/);
    });

    it('allow one primary code per creator', async () => {
      const { creatorId } = await seedCreator(db.sql, 'primary');
      await db.sql`INSERT INTO creator_codes (code, creator_id, is_primary) VALUES ('PRIMARY', ${creatorId}, true)`;
      await expect(
        db.sql`INSERT INTO creator_codes (code, creator_id, is_primary) VALUES ('PRIMARY2', ${creatorId}, true)`,
      ).rejects.toThrow(/creator_codes_one_primary/);
      await db.sql`INSERT INTO creator_codes (code, creator_id, is_primary) VALUES ('PRIMARY3', ${creatorId}, false)`;
    });

    it('cannot be moved to another creator or renamed by the application role', async () => {
      const owner = await seedCreator(db.sql, 'codeowner');
      const taker = await seedCreator(db.sql, 'codetaker');
      await db.sql`INSERT INTO creator_codes (code, creator_id) VALUES ('OWNED', ${owner.creatorId})`;
      await expect(
        asApp(
          db.sql,
          (tx) => tx`UPDATE creator_codes SET creator_id = ${taker.creatorId} WHERE code = 'OWNED'`,
        ),
      ).rejects.toThrow(/permission denied/);
      await expect(
        asApp(db.sql, (tx) => tx`UPDATE creator_codes SET code = 'RENAMED' WHERE code = 'OWNED'`),
      ).rejects.toThrow(/permission denied/);
      // Switching the primary flag is allowed.
      await asApp(
        db.sql,
        (tx) => tx`UPDATE creator_codes SET is_primary = true WHERE code = 'OWNED'`,
      );
    });
  });

  it('gives each channel to one creator only', async () => {
    const first = await seedCreator(db.sql, 'chan_one');
    const second = await seedCreator(db.sql, 'chan_two');
    await db.sql`
      INSERT INTO channels (creator_id, platform, platform_channel_id, verified_via)
      VALUES (${first.creatorId}, 'twitch', '12345', 'oauth')
    `;
    await expect(db.sql`
      INSERT INTO channels (creator_id, platform, platform_channel_id, verified_via)
      VALUES (${second.creatorId}, 'twitch', '12345', 'oauth')
    `).rejects.toThrow(/channels_platform_platform_channel_id_key/);
    await db.sql`
      INSERT INTO channels (creator_id, platform, platform_channel_id, verified_via)
      VALUES (${second.creatorId}, 'youtube', '12345', 'description_code')
    `;
  });

  it('keeps accepted terms as a permanent record', async () => {
    const { userId } = await seedCreator(db.sql, 'terms');
    await asApp(db.sql, async (tx) => {
      await tx`INSERT INTO terms_acceptances (user_id, document, version) VALUES (${userId}, 'creator', '2026-12-08')`;
    });
    await db.sql`INSERT INTO terms_acceptances (user_id, document, version) VALUES (${userId}, 'creator', '2026-12-08')`;
    await expect(
      asApp(
        db.sql,
        (tx) => tx`UPDATE terms_acceptances SET version = 'x' WHERE user_id = ${userId}`,
      ),
    ).rejects.toThrow(/permission denied/);
    await expect(
      asApp(db.sql, (tx) => tx`DELETE FROM terms_acceptances WHERE user_id = ${userId}`),
    ).rejects.toThrow(/permission denied/);
  });

  it('lets the application role write ordinary rows', async () => {
    await asApp(db.sql, async (tx) => {
      const { creatorId } = await seedCreator(tx, 'approle');
      await tx`INSERT INTO creator_codes (code, creator_id, is_primary) VALUES ('APPROLE', ${creatorId}, true)`;
      await tx`UPDATE creators SET tier = 'full' WHERE id = ${creatorId}`;
    });
  });
});
