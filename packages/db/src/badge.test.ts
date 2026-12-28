import { randomUUID } from 'node:crypto';

import { DATABASE_HOOK_TIMEOUT_MS } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  BADGE_DEFAULTS,
  badgeEvents,
  badgeSettings,
  creatorBadge,
  saveBadgeSettings,
  type BadgeChange,
} from './badge';
import { moveCodeAway, seedCreator, someoneWaits, useMigratedDatabase } from './test-helpers';

describe('the in-game badge (plan 9.6, T38, P15)', () => {
  const db = useMigratedDatabase();
  /** The api: the application role. */
  let sql: postgres.Sql;
  beforeAll(() => {
    sql = postgres(db.url, {
      prepare: false,
      max: 5,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(() => sql.end());

  let made = 0;
  /** A streamer with a code, and their copy of the horror game. */
  async function streamer() {
    const handle = `maya_${(made += 1)}`;
    const { userId, creatorId } = await seedCreator(db.sql, handle);
    const code = handle.toUpperCase();
    await db.sql`
      INSERT INTO creator_codes (creator_id, code, is_primary) VALUES (${creatorId}, ${code}, true)
    `;
    const [copy] = await db.sql<{ id: string }[]>`
      INSERT INTO entitlements (user_id, game_id, kind)
      SELECT ${userId}, id, 'creator' FROM games WHERE slug = 'horror' RETURNING id
    `;
    return { creatorId, code, copy: copy?.id ?? '' };
  }
  /** What happens to a streamer: a sale, unless `change` says otherwise. */
  const happens = (
    tx: postgres.Sql | postgres.TransactionSql,
    creatorId: string,
    change: { kind?: string; game?: string; test?: boolean; at?: Date } = {},
  ) => tx`
    INSERT INTO sale_events (creator_id, game_id, kind, is_test, created_at)
    SELECT ${creatorId}, id, ${change.kind ?? 'sale'}, ${change.test ?? false},
           ${change.at ?? new Date()}
    FROM games WHERE slug = ${change.game ?? 'horror'}
  `;
  const numbers = async (copy: string, after: number) =>
    (await badgeEvents(sql, copy, after)).events.map(({ number }) => number);

  describe('what it looks like', () => {
    it('shows the code of its streamer, the same way until they change something', async () => {
      const { creatorId, code, copy } = await streamer();
      expect(await creatorBadge(sql, copy)).toEqual({
        code,
        enabled: true,
        corner: null,
        size: 'M',
        opacity: 90,
        saleFlash: false,
      });
      expect(await badgeSettings(sql, creatorId)).toEqual(BADGE_DEFAULTS);
      // One change leaves the rest as it was.
      const save = (change: BadgeChange) =>
        saveBadgeSettings(sql, creatorId, change, new Date('2027-03-01T10:00:00Z'));
      await save({ size: 'L' });
      expect(await creatorBadge(sql, copy)).toEqual({ code, ...BADGE_DEFAULTS, size: 'L' });
      const mine = { enabled: false, corner: 'bottom_left', opacity: 80, saleFlash: true } as const;
      await save(mine);
      expect(await creatorBadge(sql, copy)).toEqual({ code, ...mine, size: 'L' });
      // Back to the corner that each game picks.
      await save({ corner: null });
      expect(await badgeSettings(sql, creatorId)).toEqual({ ...mine, size: 'L', corner: null });
      const other = await streamer();
      expect(await creatorBadge(sql, other.copy)).toEqual({ code: other.code, ...BADGE_DEFAULTS });
    });

    it('takes no setting that the badge cannot have', async () => {
      const { creatorId } = await streamer();
      await sql`INSERT INTO badge_settings (creator_id) VALUES (${creatorId})`;
      for (const wrong of [
        sql`opacity = 79`,
        sql`opacity = 101`,
        sql`size = 'XL'`,
        sql`corner = 'top_center'`,
      ]) {
        await expect(
          sql`UPDATE badge_settings SET ${wrong} WHERE creator_id = ${creatorId}`,
        ).rejects.toThrow(/violates check constraint/);
      }
    });

    it('never shows a code that the store does not take', async () => {
      const { creatorId, code, copy } = await streamer();
      await db.sql`INSERT INTO creator_codes (creator_id, code) VALUES (${creatorId}, 'MAYAS_OLD')`;
      const shown = async () => (await creatorBadge(sql, copy)).code;
      const become = (status: string) =>
        db.sql`UPDATE creators SET status = ${status} WHERE id = ${creatorId}`;
      const seen = [];
      for (const status of ['active', 'paused', 'suspended', 'closed', 'active']) {
        await become(status);
        seen.push(await shown());
      }
      expect(seen).toEqual([code, code, null, null, code]);
      // A founder gave it to the channel whose name it is (P13). A new one comes with a sign-in.
      await moveCodeAway(db.sql, code);
      expect(await shown()).toBeNull();
      await sql`
        INSERT INTO creator_codes (creator_id, code, is_primary)
        VALUES (${creatorId}, ${`NEW_${code}`}, true)
      `;
      expect(await shown()).toBe(`NEW_${code}`);
    });
  });

  describe('the sales it flashes for', () => {
    it('starts with now, then tells each sale once, the oldest first', async () => {
      const [maya, other] = [await streamer(), await streamer()];
      expect(await badgeEvents(sql, maya.copy, null)).toEqual({ last: 0, events: [] });
      await happens(sql, maya.creatorId);
      // The game was started again: what is over is over.
      expect(await badgeEvents(sql, maya.copy, null)).toEqual({ last: 1, events: [] });
      expect(await badgeEvents(sql, maya.copy, 1)).toEqual({ last: 1, events: [] });

      const at = new Date('2027-03-01T18:55:31Z');
      await happens(sql, other.creatorId);
      await happens(sql, maya.creatorId, { game: 'cozy', at });
      await happens(sql, maya.creatorId, { test: true, at });
      const news = {
        last: 3,
        events: [
          { number: 2, game: 'cozy', occurredAt: at, isTest: false },
          { number: 3, game: 'horror', occurredAt: at, isTest: true },
        ],
      };
      expect(await badgeEvents(sql, maya.copy, 1)).toEqual(news);
      // An answer that got lost is given again.
      expect(await badgeEvents(sql, maya.copy, 1)).toEqual(news);
      expect(await badgeEvents(sql, maya.copy, 3)).toEqual({ last: 3, events: [] });
      expect(await numbers(other.copy, 0)).toEqual([1]);
    });

    it('is for sales alone, and reads past the rest', async () => {
      const { creatorId, copy } = await streamer();
      await happens(sql, creatorId, { kind: 'notify_signup' });
      await happens(sql, creatorId);
      await happens(sql, creatorId, { kind: 'notify_signup' });
      const { last, events } = await badgeEvents(sql, copy, 0);
      expect([last, events.map(({ number }) => number)]).toEqual([3, [2]]);
    });

    it('gives a long list in parts, and leaves nothing out', async () => {
      const { creatorId, copy } = await streamer();
      await sql`
        INSERT INTO sale_events (creator_id, game_id, kind)
        SELECT ${creatorId}, g.id, 'sale' FROM games g, generate_series(1, 120) WHERE slug = 'cozy'
      `;
      const seen: number[] = [];
      const sizes: number[] = [];
      for (let after = 0; sizes.at(-1) !== 0;) {
        const { last, events } = await badgeEvents(sql, copy, after);
        sizes.push(events.length);
        seen.push(...events.map(({ number }) => number));
        after = last;
      }
      expect(sizes).toEqual([50, 50, 20, 0]);
      expect(seen).toEqual(Array.from({ length: 120 }, (_, i) => i + 1));
    });

    it('starts again from now with a number that is not this streamer’s', async () => {
      const { creatorId, copy } = await streamer();
      await happens(sql, creatorId);
      expect(await badgeEvents(sql, copy, 40)).toEqual({ last: 1, events: [] });
      await happens(sql, creatorId);
      expect(await numbers(copy, 1)).toEqual([2]);
      // A licence whose owner is no streamer has nothing to show either.
      expect(await badgeEvents(sql, randomUUID(), 0)).toEqual({ last: 0, events: [] });
    });

    it('never passes over a sale that was still being written', async () => {
      const [maya, other] = [await streamer(), await streamer()];
      let second: Promise<unknown> | undefined;
      await sql.begin(async (first) => {
        await happens(first, maya.creatorId, { game: 'cozy' });
        second = happens(sql, maya.creatorId, { game: 'horror' }).execute();
        // It waits, so nobody can read number 2 while number 1 is not there. Others need not.
        await someoneWaits(db.sql);
        await happens(sql, other.creatorId);
        expect(await badgeEvents(sql, maya.copy, 0)).toEqual({ last: 0, events: [] });
      });
      await second;
      const { events } = await badgeEvents(sql, maya.copy, 0);
      expect(events.map(({ number, game }) => `${number} ${game}`)).toEqual(['1 cozy', '2 horror']);
    });
  });

  describe('what may be known of a sale', () => {
    it('AT-37 has no column for a price, a country, a buyer or earnings', async () => {
      const columns = await db.sql<{ name: string }[]>`
        SELECT column_name AS name FROM information_schema.columns
        WHERE table_name = 'sale_events' ORDER BY ordinal_position
      `;
      expect(columns.map(({ name }) => name)).toEqual([
        'creator_id',
        'number',
        'game_id',
        'kind',
        'is_test',
        'created_at',
        // Whether alerts were off for its code.
        'silent',
      ]);
      const { creatorId } = await streamer();
      await expect(happens(sql, creatorId, { kind: 'sale of $29.99' })).rejects.toThrow(
        /violates check constraint/,
      );
    });

    it('is written once by the app, which cannot change, remove or number it', async () => {
      const { creatorId } = await streamer();
      await happens(sql, creatorId);
      for (const attempt of [
        sql`UPDATE sale_events SET is_test = true WHERE creator_id = ${creatorId}`,
        sql`DELETE FROM sale_events WHERE creator_id = ${creatorId}`,
        sql`
          INSERT INTO sale_events (creator_id, game_id, kind, number)
          SELECT ${creatorId}, id, 'sale', 9 FROM games WHERE slug = 'cozy'`,
        sql`DELETE FROM badge_settings WHERE creator_id = ${creatorId}`,
      ]) {
        await expect(attempt).rejects.toThrow(/permission denied/);
      }
    });
  });
});
