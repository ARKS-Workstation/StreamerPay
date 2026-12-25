import { randomUUID } from 'node:crypto';

import {
  generateKeyEntry,
  overlayToken,
  parseKeyring,
  readOverlayToken,
  uuidv7,
  type Keyring,
} from '@sp/domain';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { saveTimeZone } from './dashboard-settings';
import { migrate } from './migrate';
import {
  OVERLAY_DEFAULTS,
  overlayAddressToken,
  overlayOfTicket,
  overlayOfToken,
  overlaySettings,
  overlayState,
  overlayStates,
  renewOverlayAddress,
  resetOverlayCount,
  saveOverlaySettings,
  sendTestAlert,
  type OverlayChange,
} from './overlay';
import { atOnce, seedCreator } from './test-helpers';

/** The stream overlay (plan 9.7, T39) against a real database, as the app. */
describe('the stream overlay', () => {
  const db = useTestDatabase();
  let sql: postgres.Sql;
  const entry = generateKeyEntry(1);
  const ring = (...entries: string[]) =>
    parseKeyring(entries.join(','), { min: 32, max: 32 }, 'SEALING_KEYS');
  const sealing = ring(entry);
  const NOW = new Date('2027-03-01T10:00:00Z');

  beforeAll(async () => {
    await migrate(db.url);
    sql = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(() => sql.end());

  let made = 0;
  const streamer = async () => (await seedCreator(db.sql, `overlay_${(made += 1)}`)).creatorId;
  const address = (creatorId: string, keys: Keyring = sealing) =>
    overlayAddressToken(sql, { creatorId, sealing: keys, now: NOW });
  const renew = (creatorId: string, keys: Keyring = sealing) =>
    renewOverlayAddress(sql, { creatorId, sealing: keys, now: NOW });
  const tokens = (creatorId: string) => db.sql<{ hash: string; live: boolean }[]>`
    SELECT token_hash AS hash, revoked_at IS NULL AS live FROM overlay_tokens
    WHERE creator_id = ${creatorId} ORDER BY created_at, id
  `;

  describe("a streamer's address", () => {
    it('is made when they first ask, and is the same from then on', async () => {
      const [maya, tom] = [await streamer(), await streamer()];
      const token = await address(maya);
      expect(token).toMatch(/^spo_/);
      expect(await address(maya)).toBe(token);
      expect(await address(tom)).not.toBe(token);
      expect(await tokens(maya)).toHaveLength(1);
    });

    it('is kept as a hash only: no column of the row gives it away', async () => {
      const maya = await streamer();
      const token = (await address(maya)) ?? '';
      const rows = await db.sql`SELECT * FROM overlay_tokens WHERE creator_id = ${maya}`;
      expect(rows).toMatchObject([{ token_hash: readOverlayToken(token)?.hash, key_version: 1 }]);
      const secret = Buffer.from(token.slice(4), 'base64url').subarray(16);
      const stored = JSON.stringify(rows);
      for (const form of [token, token.slice(4), secret.toString('hex'), secret.toString('base64')])
        expect(stored).not.toContain(form);
    });

    it('is replaced by one press, and the old one opens nothing any more', async () => {
      const maya = await streamer();
      const first = (await address(maya)) ?? '';
      const second = await renew(maya);
      expect(second).not.toBe(first);
      expect(await address(maya)).toBe(second);
      expect((await tokens(maya)).map(({ live }) => live)).toEqual([false, true]);
      expect(await overlayOfToken(sql, first)).toBeNull();
      expect(await overlayOfToken(sql, second)).toMatchObject({ creatorId: maya });
      // Without one before, a press makes the first.
      const tom = await streamer();
      const made = await renew(tom);
      expect(await address(tom)).toBe(made);
    });

    it('is one, however many ask or press at once', async () => {
      const maya = await streamer();
      const together = (act: () => Promise<string | null>) =>
        atOnce(
          db.sql,
          (tx) => tx`
            SELECT pg_advisory_xact_lock(hashtextextended(${`overlay_token:${maya}`}, 0))
          `,
          Array.from({ length: 4 }, () => act),
        );
      expect(new Set(await together(() => address(maya))).size).toBe(1);
      const pressed = await together(() => renew(maya));
      expect(new Set(pressed).size).toBe(4);
      expect((await tokens(maya)).filter(({ live }) => live)).toHaveLength(1);
      expect(pressed).toContain(await address(maya));
    });

    it('can be shown for as long as we have the key it came from', async () => {
      const maya = await streamer();
      const token = await address(maya);
      const second = generateKeyEntry(2);
      expect(await address(maya, ring(entry, second))).toBe(token);
      // The key is gone, or another one goes by its number: no address, rather than a wrong one.
      expect(await address(maya, ring(second))).toBeNull();
      expect(await address(maya, ring(generateKeyEntry(1)))).toBeNull();
      // The overlay itself needs no key, and a new address has one.
      expect(await overlayOfToken(sql, token ?? '')).toMatchObject({ creatorId: maya });
      const next = await renew(maya, ring(second));
      expect(await address(maya, ring(second))).toBe(next);
    });
  });

  describe('whom it opens for', () => {
    it('whoever has the token, and where its streamer put things', async () => {
      const maya = await streamer();
      const token = (await address(maya)) ?? '';
      const tokenId = readOverlayToken(token)?.id;
      const layout = { alertAt: 'top_center', counterAt: 'top_right', calm: false, version: 0 };
      expect(await overlayOfToken(sql, token)).toEqual({ tokenId, creatorId: maya, layout });
      await sql`
        INSERT INTO overlay_settings (creator_id, alert_at, counter_at, calm)
        VALUES (${maya}, 'bottom_left', 'top_left', true)
      `;
      const moved = { alertAt: 'bottom_left', counterAt: 'top_left', calm: true, version: 1 };
      expect(await overlayOfToken(sql, token)).toEqual({ tokenId, creatorId: maya, layout: moved });
    });

    it('nobody with the right row and a wrong secret, or with a row that is not there', async () => {
      const maya = await streamer();
      const token = (await address(maya)) ?? '';
      const { id = '' } = readOverlayToken(token) ?? {};
      const guess = overlayToken(ring(generateKeyEntry(1)), id).token;
      expect(readOverlayToken(guess)?.id).toBe(id);
      for (const wrong of [guess, overlayToken(sealing, uuidv7()).token, '', 'spo_x', randomUUID()])
        expect(await overlayOfToken(sql, wrong)).toBeNull();
    });

    it('a ticket for as long as the token it came from', async () => {
      const maya = await streamer();
      const { id: tokenId = '' } = readOverlayToken((await address(maya)) ?? '') ?? {};
      const ticket = { tokenId, creatorId: maya };
      expect(await overlayOfTicket(sql, ticket)).toMatchObject(ticket);
      await renew(maya);
      expect(await overlayOfTicket(sql, ticket)).toBeNull();
    });
  });

  describe('what it can learn', () => {
    const MINUTE = 60_000;
    const ago = (minutes: number) => new Date(NOW.getTime() - minutes * MINUTE);
    /** A streamer with a code, and an address. */
    async function withCode() {
      const creatorId = await streamer();
      const code = `OVERLAY_${made}`;
      const [row] = await db.sql<{ id: string }[]>`
        INSERT INTO creator_codes (creator_id, code, is_primary)
        VALUES (${creatorId}, ${code}, true) RETURNING id
      `;
      return { creatorId, code, codeId: row?.id ?? '' };
    }
    const happens = (
      creatorId: string,
      change: { kind?: string; game?: string; test?: boolean; at?: Date } = {},
    ) => sql`
      INSERT INTO sale_events (creator_id, game_id, kind, is_test, created_at)
      SELECT ${creatorId}, id, ${change.kind ?? 'sale'}, ${change.test ?? false}, ${change.at ?? NOW}
      FROM games WHERE slug = ${change.game ?? 'horror'}
    `;
    const set = (creatorId: string, change: Record<string, string | Date | boolean>) => sql`
      INSERT INTO overlay_settings ${sql({ creator_id: creatorId, ...change })}
      ON CONFLICT (creator_id) DO UPDATE SET ${sql(change)}
    `;
    const status = (slug: string, now: string) =>
      db.sql`UPDATE games SET status = ${now} WHERE slug = ${slug}`;
    const count = async (creatorId: string, now = NOW) =>
      (await overlayState(sql, creatorId, now)).counter;

    it('of a streamer without a sale: their code, and nothing to show', async () => {
      const { creatorId, code } = await withCode();
      const tokenId = readOverlayToken((await address(creatorId)) ?? '')?.id;
      expect(await overlayState(sql, creatorId, NOW)).toEqual({
        ...{ tokenId, code, version: 0, last: 0, events: [] },
        counter: { kind: 'signups', value: 0 },
      });
      // Somebody who is not there, or has no code yet.
      expect(await overlayState(sql, randomUUID(), NOW)).toMatchObject({
        code: null,
        counter: null,
      });
      expect(await overlayState(sql, await streamer(), NOW)).toMatchObject({
        ...{ code: null, tokenId: null },
      });
    });

    it('of what happened in the last two minutes, in its order, and no more', async () => {
      const { creatorId } = await withCode();
      const other = await withCode();
      await happens(creatorId, { at: ago(3) });
      await happens(creatorId, { at: new Date(NOW.getTime() - 119_000), game: 'cozy' });
      await happens(other.creatorId);
      await happens(creatorId, { kind: 'notify_signup', game: 'szr' });
      await happens(creatorId, { test: true });
      const { last, events } = await overlayState(sql, creatorId, NOW);
      const titles = await db.sql<{ slug: string; title: string }[]>`SELECT slug, title FROM games`;
      const title = (slug: string) => titles.find((game) => game.slug === slug)?.title;
      expect(last).toBe(4);
      expect(events).toEqual([
        { number: 2, kind: 'sale', game: title('cozy'), isTest: false },
        { number: 3, kind: 'signup', game: title('szr'), isTest: false },
        { number: 4, kind: 'sale', game: title('horror'), isTest: true },
      ]);
      expect(
        (await overlayState(sql, creatorId, new Date(NOW.getTime() + 121_000))).events,
      ).toEqual([]);
    });

    it('nothing while the streamer has no code that works', async () => {
      const { creatorId, code } = await withCode();
      for (const [now, shown] of [
        ['suspended', null],
        ['paused', code],
        ['active', code],
      ] as const) {
        await db.sql`UPDATE creators SET status = ${now} WHERE id = ${creatorId}`;
        expect((await overlayState(sql, creatorId, NOW)).code).toBe(shown);
      }
      await db.sql`UPDATE creator_codes SET is_primary = false WHERE creator_id = ${creatorId}`;
      expect((await overlayState(sql, creatorId, NOW)).code).toBeNull();
    });

    describe('of the counter', () => {
      it('counts sales ever, and today where the streamer is, but no test and no sign-up', async () => {
        const { creatorId } = await withCode();
        // 10:00 UTC on March 1 is 11:00 in Stockholm, midnight in Honolulu, and 23:00 on the day
        // before in Pago Pago.
        for (const at of ['2027-02-28T09:59:59Z', '2027-02-28T10:00:00Z', '2027-02-28T22:59:59Z']) {
          await happens(creatorId, { at: new Date(at) });
        }
        for (const at of ['2027-02-28T23:00:00Z', '2027-03-01T00:00:00Z', '2027-03-01T09:00:00Z']) {
          await happens(creatorId, { at: new Date(at), game: 'cozy' });
        }
        await happens(creatorId, { test: true });
        await happens(creatorId, { kind: 'notify_signup' });
        await set(creatorId, { counter: 'all_time' });
        expect(await count(creatorId)).toEqual({ kind: 'all_time', value: 6 });
        await set(creatorId, { counter: 'today' });
        expect(await count(creatorId)).toEqual({ kind: 'today', value: 2 });
        for (const [zone, value] of [
          ['Europe/Stockholm', 3],
          ['Pacific/Honolulu', 0],
          ['Pacific/Pago_Pago', 4],
          ['UTC', 2],
        ] as const) {
          await saveTimeZone(sql, creatorId, zone, NOW);
          expect([zone, (await count(creatorId))?.value]).toEqual([zone, value]);
        }
      });

      it('counts "this stream" from when it began, on whichever platform it began first', async () => {
        const { creatorId } = await withCode();
        await set(creatorId, { counter: 'stream' });
        for (const minutes of [300, 200, 100, 50, 10])
          await happens(creatorId, { at: ago(minutes) });
        const live = (platform: string, isLive: boolean, since: Date) => db.sql`
          INSERT INTO live_status (creator_id, platform, is_live, since)
          VALUES (${creatorId}, ${platform}, ${isLive}, ${since})
          ON CONFLICT (creator_id, platform) DO UPDATE
          SET is_live = excluded.is_live, since = excluded.since
        `;
        const value = async () => (await count(creatorId))?.value;
        // We never saw them live: everything there is.
        expect(await value()).toBe(5);
        await live('twitch', true, ago(120));
        expect(await value()).toBe(3);
        await live('youtube', true, ago(60));
        expect(await value()).toBe(3);
        await live('twitch', false, ago(20));
        expect(await value()).toBe(2);
        // Over on both: a stream that we do not see would have begun after that.
        await live('youtube', false, ago(30));
        expect(await value()).toBe(1);
      });

      it('starts again at "Reset", until the next stream begins', async () => {
        const { creatorId } = await withCode();
        await set(creatorId, { counter: 'stream', counter_at: 'top_left' });
        await db.sql`
          INSERT INTO live_status (creator_id, platform, is_live, since)
          VALUES (${creatorId}, 'twitch', true, ${ago(120)})
        `;
        for (const minutes of [100, 10]) await happens(creatorId, { at: ago(minutes) });
        await resetOverlayCount(sql, creatorId, ago(50));
        expect(await count(creatorId)).toEqual({ kind: 'stream', value: 1 });
        // What the streamer set stays, and the overlay has no layout to read again.
        expect(await overlayState(sql, creatorId, NOW)).toMatchObject({ version: 1 });
        await db.sql`UPDATE live_status SET since = ${ago(5)} WHERE creator_id = ${creatorId}`;
        expect((await count(creatorId))?.value).toBe(0);
        // Also for somebody who has changed nothing else.
        const other = await withCode();
        await resetOverlayCount(sql, other.creatorId, NOW);
        expect(
          await db.sql`
          SELECT counted_from FROM overlay_settings WHERE creator_id = ${other.creatorId}
        `,
        ).toEqual([{ counted_from: NOW }]);
      });

      it('counts sign-ups for a launch to come, the ones that count for the streamer', async () => {
        const { creatorId, codeId } = await withCode();
        const other = await withCode();
        const signUp = (
          game: string,
          { code = codeId, confirmed = true, uncounted = null as string | null } = {},
        ) => {
          const email = `${randomUUID()}@example.test`;
          return db.sql`
            INSERT INTO notify_signups (game_id, email, email_normalized, creator_code_id,
                                        confirm_token_hash, consent_version, confirmed_at, uncounted)
            SELECT id, ${email}, ${email}, ${code}, ${randomUUID().replaceAll('-', '').repeat(2)}, 1,
                   ${confirmed ? NOW : null}, ${uncounted}
            FROM games WHERE slug = ${game}
          `;
        };
        await signUp('horror');
        await signUp('cozy');
        // Another streamer's, one that nobody confirmed, and one that does not count (T57).
        await signUp('horror', { code: other.codeId });
        await signUp('horror', { confirmed: false });
        await signUp('horror', { uncounted: 'disposable' });
        expect(await count(creatorId)).toEqual({ kind: 'signups', value: 2 });
        // A game that is out has no launch to wait for.
        await set(creatorId, { counter: 'signups' });
        await status('cozy', 'on_sale');
        expect(await count(creatorId)).toEqual({ kind: 'signups', value: 1 });
        await status('cozy', 'announced');
      });

      it('is what the streamer chose; until then sign-ups, and sales once a game is out', async () => {
        const { creatorId } = await withCode();
        await happens(creatorId);
        const kind = async () => (await count(creatorId))?.kind ?? null;
        try {
          expect(await kind()).toBe('signups');
          await status('horror', 'on_sale');
          expect(await kind()).toBe('stream');
          // Two launches are still to come.
          await set(creatorId, { counter: 'signups' });
          expect(await kind()).toBe('signups');
          await status('cozy', 'on_sale');
          await status('szr', 'on_sale');
          expect(await kind()).toBe('stream');
          await set(creatorId, { counter: 'off' });
          expect(await kind()).toBeNull();
        } finally {
          await db.sql`UPDATE games SET status = 'announced'`;
        }
      });
    });

    it('of a test alert: that it is one, and no count of it', async () => {
      const { creatorId } = await withCode();
      await set(creatorId, { counter: 'all_time' });
      await sendTestAlert(sql, creatorId, NOW);
      const { events, counter } = await overlayState(sql, creatorId, NOW);
      const [horror] = await db.sql`SELECT title FROM games WHERE slug = 'horror'`;
      expect(events).toEqual([{ number: 1, kind: 'sale', game: horror?.title, isTest: true }]);
      expect(counter?.value).toBe(0);
    });
  });

  it('looks several streamers up at once, and gives each their own', async () => {
    const [maya, tom] = [await streamer(), await streamer()];
    await sendTestAlert(sql, maya, NOW);
    await saveOverlaySettings(sql, tom, { counter: 'all_time' }, NOW);
    await address(tom);
    const nobody = randomUUID();
    const states = await overlayStates(sql, [maya, tom, nobody], NOW);
    expect([...states.keys()].sort()).toEqual([maya, tom].sort());
    for (const id of [maya, tom]) expect(states.get(id)).toEqual(await overlayState(sql, id, NOW));
    expect(states.get(maya)).toMatchObject({ last: 1, tokenId: null, version: 0 });
    expect(states.get(tom)).toMatchObject({ last: 0, tokenId: expect.any(String), version: 1 });
  });

  describe('what a streamer sets', () => {
    it('is the defaults, until they change one thing, which leaves the rest', async () => {
      const maya = await streamer();
      expect(await overlaySettings(sql, maya)).toEqual(OVERLAY_DEFAULTS);
      expect(await saveOverlaySettings(sql, maya, { calm: true }, NOW)).toBe(true);
      expect(await overlaySettings(sql, maya)).toEqual({
        ...OVERLAY_DEFAULTS,
        ...{ calm: true, version: 1 },
      });
      await saveOverlaySettings(sql, maya, { alertAt: 'top_left', counter: 'today' }, NOW);
      expect(await overlaySettings(sql, maya)).toEqual({
        ...{
          alertAt: 'top_left',
          counterAt: 'top_right',
          counter: 'today',
          calm: true,
          version: 2,
        },
      });
      // Nobody else's is touched.
      expect(await overlaySettings(sql, await streamer())).toEqual(OVERLAY_DEFAULTS);
    });

    it('never puts both in one place, whatever was there before', async () => {
      const maya = await streamer();
      const save = (change: OverlayChange) => saveOverlaySettings(sql, maya, change, NOW);
      // The counter stands at the top right until they move it.
      expect(await save({ alertAt: 'top_right' })).toBe(false);
      expect(await overlaySettings(sql, maya)).toEqual(OVERLAY_DEFAULTS);
      expect(await save({ alertAt: 'top_right', counterAt: 'top_center' })).toBe(true);
      expect(await save({ counterAt: 'top_right' })).toBe(false);
      expect(await overlaySettings(sql, maya)).toMatchObject({
        ...{ alertAt: 'top_right', counterAt: 'top_center', version: 1 },
      });
    });

    it('keeps "Reset" when it changes something else', async () => {
      const maya = await streamer();
      await resetOverlayCount(sql, maya, NOW);
      await saveOverlaySettings(sql, maya, { calm: true }, NOW);
      expect(
        await db.sql`SELECT counted_from FROM overlay_settings WHERE creator_id = ${maya}`,
      ).toEqual([{ counted_from: NOW }]);
    });
  });

  it('lets the app end an address, and not change one', async () => {
    const maya = await streamer();
    await address(maya);
    for (const change of [
      sql`UPDATE overlay_tokens SET token_hash = ${'ab'.repeat(32)} WHERE creator_id = ${maya}`,
      sql`UPDATE overlay_tokens SET creator_id = ${maya}`,
      sql`UPDATE overlay_tokens SET key_version = 2`,
    ]) {
      await expect(change).rejects.toThrow(/permission denied/);
    }
  });

  it('never has the alert and the counter in one place', async () => {
    const maya = await streamer();
    const put = (alertAt: string, counterAt: string) => sql`
      INSERT INTO overlay_settings (creator_id, alert_at, counter_at)
      VALUES (${maya}, ${alertAt}, ${counterAt})
    `;
    await expect(put('top_left', 'top_left')).rejects.toThrow(/overlay_settings_check/);
    await expect(put('center', 'top_left')).rejects.toThrow(/overlay_settings_alert_at_check/);
    await expect(put('top_right', 'bottom_center')).rejects.toThrow(/counter_at_check/);
    // The counter stands at the top right until they move it.
    await expect(
      sql`INSERT INTO overlay_settings (creator_id, alert_at) VALUES (${maya}, 'top_right')`,
    ).rejects.toThrow(/overlay_settings_check/);
  });
});
