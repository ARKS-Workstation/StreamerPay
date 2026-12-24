import { randomUUID } from 'node:crypto';

import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { agreedVersions, agreeToGameLicence, agreeToTerms, lastAgreed } from './terms';
import { useMigratedDatabase } from './test-helpers';

describe('agreeing to a text (plan 9.1, T52)', () => {
  const db = useMigratedDatabase();
  let app: postgres.Sql;
  beforeAll(() => {
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  });
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });

  async function user(email: string): Promise<string> {
    const [row] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
    `;
    return row?.id ?? '';
  }

  it('keeps each version once, with the time it was first agreed to', async () => {
    const userId = await user('agrees@example.test');
    const at = (day: number) => new Date(Date.UTC(2027, 0, day));
    const agree = (version: string, day: number) =>
      agreeToTerms(app, { userId, document: 'creator', version, now: at(day) });
    expect(await agreedVersions(app, userId, 'creator')).toEqual([]);
    expect(await lastAgreed(app, userId, 'creator')).toBeNull();
    expect(await agree('1.0', 1)).toBe(true);
    // The same press twice, or going back to the page.
    expect(await Promise.all([agree('1.0', 2), agree('1.0', 3)])).toEqual([false, false]);
    expect(await agree('1.1', 40)).toBe(true);
    expect(await agreedVersions(app, userId, 'creator')).toEqual(['1.0', '1.1']);
    expect(await lastAgreed(app, userId, 'creator')).toEqual({ version: '1.1', at: at(40) });
    const [first] = await db.sql`
      SELECT accepted_at FROM terms_acceptances WHERE user_id = ${userId} AND version = '1.0'
    `;
    expect(first).toEqual({ accepted_at: at(1) });
    // Another person, or another text, is another agreement.
    expect(await agreedVersions(app, userId, 'privacy')).toEqual([]);
    expect(await agreedVersions(app, await user('other@example.test'), 'creator')).toEqual([]);
  });

  describe('of a game, in the game (plan 8.1)', () => {
    const at = (day: number) => new Date(Date.UTC(2027, 0, day));
    async function copy(userId: string, game: string): Promise<string> {
      const [made] = await db.sql<{ id: string }[]>`
        INSERT INTO entitlements (user_id, game_id, kind)
        SELECT ${userId}, id, 'review' FROM games WHERE slug = ${game} RETURNING id
      `;
      return made?.id ?? '';
    }
    const kept = async (userId: string) => [
      ...(await db.sql`
        SELECT document, version, entitlement_id, install_id, accepted_at FROM terms_acceptances
        WHERE user_id = ${userId} ORDER BY accepted_at
      `),
    ];

    it("is kept for each install with its licence, in the holder's name", async () => {
      const userId = await user('plays@example.test');
      const [horror, cozy] = [await copy(userId, 'horror'), await copy(userId, 'cozy')];
      const [pc, laptop] = [randomUUID(), randomUUID()];
      const accept = (entitlementId: string, installId: string, version: string, day: number) =>
        app.begin((tx) =>
          agreeToGameLicence(tx, { entitlementId, installId, version, now: at(day) }),
        );
      // At checkout, on the website, first (Game Licence 2.3): that one is about no install.
      const bought = { userId, document: 'eula' as const, version: '1.0', now: at(1) };
      expect(await agreeToTerms(app, bought)).toBe(true);
      expect(await accept(horror, pc, '1.0', 2)).toBe(true);
      expect(
        await Promise.all([accept(horror, pc, '1.0', 3), accept(horror, pc, '1.0', 4)]),
      ).toEqual([false, false]);
      expect(await agreeToTerms(app, { ...bought, now: at(5) })).toBe(false);
      expect(await accept(horror, laptop, '1.0', 6)).toBe(true);
      expect(await accept(cozy, pc, '1.0', 7)).toBe(true);
      expect(await accept(horror, pc, '1.1', 8)).toBe(true);
      const row = (
        version: string,
        licence: string | null,
        install: string | null,
        day: number,
      ) => ({
        document: 'eula',
        version,
        entitlement_id: licence,
        install_id: install,
        accepted_at: at(day),
      });
      expect(await kept(userId)).toEqual([
        row('1.0', null, null, 1),
        row('1.0', horror, pc, 2),
        row('1.0', horror, laptop, 6),
        row('1.0', cozy, pc, 7),
        row('1.1', horror, pc, 8),
      ]);
      // There is no such licence, so there is nobody who accepted anything.
      expect(await accept(randomUUID(), pc, '1.0', 9)).toBe(false);
    });

    it('names both the licence and the install, and only for the game licence', async () => {
      const userId = await user('half@example.test');
      const licence = await copy(userId, 'horror');
      for (const [document, entitlement, install] of [
        ['eula', licence, null],
        ['eula', null, randomUUID()],
        ['creator', licence, randomUUID()],
      ] as const) {
        await expect(
          app`
            INSERT INTO terms_acceptances (user_id, document, version, entitlement_id, install_id)
            VALUES (${userId}, ${document}, '1.0', ${entitlement}, ${install})
          `,
        ).rejects.toMatchObject({ constraint_name: 'terms_acceptances_licence' });
      }
      expect(await kept(userId)).toEqual([]);
    });
  });
});
