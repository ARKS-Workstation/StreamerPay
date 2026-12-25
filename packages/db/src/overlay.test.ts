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

import { migrate } from './migrate';
import {
  overlayAddressToken,
  overlayOfTicket,
  overlayOfToken,
  renewOverlayAddress,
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
