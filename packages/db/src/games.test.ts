import { terms } from '@sp/config';
import { describe, expect, it } from 'vitest';

import { isPreLaunch, listStoreGames } from './games';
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
});
