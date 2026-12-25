import { terms } from '@sp/config';
import { describe, expect, it } from 'vitest';

import {
  freeCopies,
  gameOnSale,
  getStoreGame,
  isPreLaunch,
  listGameNeeds,
  listStoreGames,
} from './games';
import { asApp, useMigratedDatabase } from './test-helpers';

/** The store's games (plan 9.1, T6, design 7.2 Game card), read as the app role. */
describe('store games', () => {
  const db = useMigratedDatabase();

  it('lists the three games in the order the terms give, before launch, on Windows', async () => {
    const games = await asApp(db.sql, (tx) => listStoreGames(tx));
    expect(games.map((g) => g.slug)).toEqual(['horror', 'cozy', 'szr']);
    for (const game of games) {
      expect(game).toMatchObject({ status: 'announced', platforms: ['windows'] });
      expect(isPreLaunch(game)).toBe(true);
      // The list price mirrors config (T5), as integer cents.
      expect(game.listPriceCents).toBe(
        BigInt(terms.games.find((g) => g.slug === game.slug)?.list_price_cents ?? 0),
      );
    }
  });

  it('lets the console set the platforms and status, hides a retired game', async () => {
    await asApp(db.sql, async (tx) => {
      await tx`UPDATE games SET platforms = ARRAY['windows', 'mac'], status = 'on_sale' WHERE slug = 'cozy'`;
      await tx`UPDATE games SET status = 'retired' WHERE slug = 'szr'`;
      const games = await listStoreGames(tx);
      expect(games.map((g) => [g.slug, g.platforms, isPreLaunch(g)])).toEqual([
        ['horror', ['windows'], true],
        ['cozy', ['windows', 'mac'], false],
      ]);
    });
    for (const bad of [[], ['linux'], ['windows', 'windows'], ['windows', 'mac', 'mac']]) {
      await expect(
        asApp(
          db.sql,
          (tx) => tx`UPDATE games SET platforms = ${bad}::text[] WHERE slug = 'horror'`,
        ),
      ).rejects.toThrow(/check constraint/);
    }
  });

  it('gives what every game in the store needs, as its own page does', async () => {
    await asApp(db.sql, async (tx) => {
      const needs = await listGameNeeds(tx);
      expect(needs.map((game) => game.slug)).toEqual(['horror', 'cozy', 'szr']);
      for (const { slug, title, requirements } of needs) {
        const page = await getStoreGame(tx, slug);
        expect({ title, requirements }).toEqual({
          title: page?.title,
          requirements: page?.requirements,
        });
        expect(requirements.length, slug).toBeGreaterThan(0);
      }
      await tx`UPDATE games SET status = 'retired' WHERE slug = 'horror'`;
      expect((await listGameNeeds(tx)).map((game) => game.slug)).toEqual(['cozy', 'szr']);
    });
  });

  it('sells a game from its launch until it leaves the store', async () => {
    await asApp(db.sql, async (tx) => {
      for (const [status, sold] of [
        ['announced', false],
        ['playtest', false],
        ['on_sale', true],
        ['retired', false],
      ] as const) {
        await tx`
          UPDATE games SET status = ${status},
            playtest_ends_at = CASE WHEN ${status} = 'playtest' THEN now() + interval '1 day' END
          WHERE slug = 'cozy'
        `;
        expect(await gameOnSale(tx, 'cozy'), status).toBe(sold);
      }
      expect(await gameOnSale(tx, 'nope')).toBe(false);
    });
  });

  it('knows which games a creator had for free, and never by a purchase (plan 9.9)', async () => {
    const made = await db.sql<{ creatorId: string; userId: string }[]>`
      WITH people AS (
        INSERT INTO users (email, email_normalized)
        SELECT name || '@free.test', name || '@free.test' FROM unnest(ARRAY['maya', 'alex']) name
        RETURNING id, split_part(email, '@', 1) AS name
      )
      INSERT INTO creators (user_id, handle) SELECT id, name FROM people
      RETURNING id AS "creatorId", user_id AS "userId"
    `;
    const [maya, alex] = made;
    if (!maya || !alex) throw new Error('no creators');
    const copy = (userId: string, slug: string, kind: string, status = 'active') => db.sql`
      INSERT INTO entitlements (user_id, game_id, kind, status, revoked_at)
      SELECT ${userId}, id, ${kind}, ${status}, CASE WHEN ${status} = 'revoked' THEN now() END
      FROM games WHERE slug = ${slug}
    `;
    expect(await freeCopies(db.sql, maya.creatorId)).toEqual(new Set());
    await copy(maya.userId, 'horror', 'creator');
    await copy(maya.userId, 'horror', 'review');
    await copy(maya.userId, 'cozy', 'creator', 'revoked');
    await db.sql`
      WITH bought AS (
        INSERT INTO orders (buyer_user_id, game_id, status, list_price_cents, discount_cents,
                            price_cents, snapshot, tax_cents, total_cents, paid_at)
        SELECT ${maya.userId}, id, 'paid', 2999, 0, 2999, '{}', 0, 2999, now()
        FROM games WHERE slug = 'szr' RETURNING id, buyer_user_id, game_id
      )
      INSERT INTO entitlements (user_id, game_id, kind, order_id)
      SELECT buyer_user_id, game_id, 'purchase', id FROM bought
    `;
    expect(await freeCopies(db.sql, maya.creatorId)).toEqual(new Set(['horror', 'cozy']));
    expect(await freeCopies(db.sql, alex.creatorId)).toEqual(new Set());
  });

  it('gives a page what the owners have said about each game, and nothing it does not know', async () => {
    const [horror, cozy, szr] = await asApp(db.sql, async (tx) => [
      await getStoreGame(tx, 'horror'),
      await getStoreGame(tx, 'cozy'),
      await getStoreGame(tx, 'szr'),
    ]);
    expect(horror).toMatchObject({
      title: 'Horror game',
      status: 'announced',
      listPriceCents: 2999n,
      pitch: 'A horror game of about 20 hours, made to be played as a series.',
      genres: ['Horror'],
      contentDescriptors: ['horror themes'],
      credit: 'Made and sold by one small studio.',
      capsule: null,
      keyArt: null,
      screenshots: [],
      trailer: null,
    });
    expect(horror?.features).toHaveLength(3);
    // Only Windows is known: the rest waits for each game's team (LG.11).
    for (const game of [horror, cozy, szr]) {
      expect(game?.requirements).toEqual([
        {
          platform: 'windows',
          level: 'minimum',
          os: 'Windows',
          processor: null,
          memory: null,
          graphics: null,
          storage: null,
        },
      ]);
    }
    expect(cozy).toMatchObject({ genres: ['Cozy', 'Platformer'], contentDescriptors: [] });
    expect(szr).toMatchObject({ genres: ['Racing'], contentDescriptors: [] });
    expect(await asApp(db.sql, (tx) => getStoreGame(tx, 'nope'))).toBeNull();
  });

  it('keeps the page under its slug when the game is renamed or retired', async () => {
    await asApp(db.sql, async (tx) => {
      await tx`UPDATE games SET title = 'The Long Dark Hall', status = 'retired' WHERE slug = 'horror'`;
      const renamed = await getStoreGame(tx, 'horror');
      expect(renamed).toMatchObject({ title: 'The Long Dark Hall', status: 'retired' });
      expect(renamed && isPreLaunch(renamed)).toBe(false);
    });
    await expect(
      db.sql`UPDATE games SET slug = 'long-dark-hall' WHERE slug = 'horror'`,
    ).rejects.toThrow(/permanent/);
  });

  it('reads art, screenshots in order and a trailer with its still and captions', async () => {
    await db.sql
      .begin(async (tx) => {
        const add = (kind: string, position: number, file: string, extra = {}) => tx`
          INSERT INTO game_media ${tx({
            game_id: tx`(SELECT id FROM games WHERE slug = 'cozy')` as never,
            kind,
            position,
            file,
            alt: `${kind} ${position}`,
            ...extra,
          })}
        `;
        await add('screenshot', 2, 'games/cozy/2.jpg');
        await add('screenshot', 1, 'games/cozy/1.jpg');
        await add('key_art', 1, 'games/cozy/key-art.jpg');
        await add('capsule', 1, 'games/cozy/capsule.jpg');
        await add('trailer', 1, 'games/cozy/trailer.mp4', {
          poster: 'games/cozy/trailer.jpg',
          captions: 'games/cozy/trailer.en.vtt',
        });
        await tx`SET LOCAL ROLE sp_app`;
        const game = await getStoreGame(tx, 'cozy');
        expect(game).toMatchObject({
          capsule: { file: 'games/cozy/capsule.jpg', alt: 'capsule 1' },
          keyArt: { file: 'games/cozy/key-art.jpg', alt: 'key_art 1' },
          trailer: { poster: 'games/cozy/trailer.jpg', captions: 'games/cozy/trailer.en.vtt' },
        });
        expect(game?.screenshots.map((s) => s.file)).toEqual([
          'games/cozy/1.jpg',
          'games/cozy/2.jpg',
        ]);
        const [, card] = await listStoreGames(tx);
        expect(card?.capsule).toEqual({ file: 'games/cozy/capsule.jpg', alt: 'capsule 1' });
        throw new Error('rollback');
      })
      .catch((error: Error) => {
        if (error.message !== 'rollback') throw error;
      });
  });

  it('refuses a horror game with no content notice, and a trailer with no still or captions', async () => {
    await expect(
      db.sql`UPDATE games SET content_descriptors = '{}' WHERE slug = 'horror'`,
    ).rejects.toThrow(/games_horror_notice/);
    const media = (values: Record<string, string>) =>
      db.sql`INSERT INTO game_media ${db.sql({
        game_id: db.sql`(SELECT id FROM games WHERE slug = 'szr')` as never,
        kind: 'trailer',
        file: 'games/szr/trailer.mp4',
        alt: 'The trailer',
        ...values,
      })}`;
    await expect(media({ poster: 'games/szr/trailer.jpg' })).rejects.toThrow(/check constraint/);
    await expect(media({ captions: 'games/szr/trailer.vtt' })).rejects.toThrow(/check constraint/);
    // A file is a key in the bucket, never an address or a path out of the game's own folder.
    for (const file of ['https://example.com/a.jpg', 'games/../secret.jpg', '/games/a.jpg']) {
      await expect(media({ kind: 'key_art', file }), file).rejects.toThrow(/check constraint/);
    }
  });

  it('lets the application read a page but not write its words, art or requirements', async () => {
    const asAppRole = (body: string) => asApp(db.sql, (tx) => tx.unsafe(body));
    for (const statement of [
      `UPDATE games SET pitch = 'x'`,
      `UPDATE games SET content_descriptors = '{gore}'`,
      `UPDATE games SET list_price_cents = 1`,
      `UPDATE game_requirements SET os = 'x'`,
      `DELETE FROM game_requirements`,
      `INSERT INTO game_media (game_id, kind, file, alt) SELECT id, 'key_art', 'games/a/b.jpg', 'x' FROM games`,
      `DELETE FROM game_media`,
    ]) {
      await expect(asAppRole(statement), statement).rejects.toThrow(/permission denied/);
    }
  });
});
