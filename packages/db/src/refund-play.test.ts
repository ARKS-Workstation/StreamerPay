import { randomUUID } from 'node:crypto';

import { LICENCE_TOKEN_DAYS, snapshot } from '@sp/config';
import { refundEligibility, type RefundOrder } from '@sp/domain';
import { DATABASE_HOOK_TIMEOUT_MS } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  approveActivation,
  consumeActivation,
  pollActivation,
  removeDevice,
  startActivation,
} from './activation';
import { giveFirstLicence, readTokenLicence } from './licences';
import { addOfflinePlay } from './offline-play';
import { addPlayedMinute, startPlaySession } from './play';
import { refundPlay } from './refund-play';
import { useMigratedDatabase } from './test-helpers';

const MINUTE = 60_000;
const DAY = 86_400_000;
const PAID = Date.parse('2027-05-01T12:00:00Z');
/** So long after payment. */
const after = (days: number, minutes = 0) => new Date(PAID + days * DAY + minutes * MINUTE);

describe('refunds by the playtime we counted (plan 6.6, 8.5)', () => {
  const db = useMigratedDatabase();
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

  interface Buyer {
    userId: string;
    entitlementId: string;
  }
  /** Somebody who has just paid for the horror game. */
  async function buyer(): Promise<Buyer> {
    const email = `${randomUUID()}@buyer.test`;
    const terms = snapshot('horror') as unknown as postgres.JSONValue;
    const [bought] = await db.sql<{ user_id: string; id: string }[]>`
      WITH person AS (
        INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
      ), paid AS (
        INSERT INTO orders (buyer_user_id, game_id, status, list_price_cents, price_cents,
                            snapshot, tax_cents, total_cents, attribution, paid_at)
        SELECT person.id, games.id, 'paid', 2999, 2999, ${db.sql.json(terms)}, 0, 2999, 'no_code',
               ${after(0)}
        FROM person, games WHERE slug = 'horror'
        RETURNING id, buyer_user_id, game_id
      )
      INSERT INTO entitlements (user_id, game_id, kind, order_id)
      SELECT buyer_user_id, game_id, 'purchase', id FROM paid
      RETURNING user_id, id
    `;
    if (!bought) throw new Error('nothing was bought');
    return { userId: bought.user_id, entitlementId: bought.id };
  }

  /** Activates the game on a device, which has contact with us at that moment. */
  async function activate({ userId }: Buyer, now: Date, installId: string = randomUUID()) {
    const device = { game: 'horror', installId, platform: 'windows', deviceName: 'PC' } as const;
    const codes = await sql.begin((tx) => startActivation(tx, device, now));
    if (!codes) throw new Error('no such game');
    const [waiting] = await sql<{ id: string }[]>`
      SELECT id FROM device_codes WHERE user_code = ${codes.userCode} AND status = 'pending'
    `;
    await approveActivation(sql, { activationId: waiting?.id ?? '', userId }, now);
    const token = await sql.begin(async (tx) => {
      const poll = await pollActivation(tx, { deviceCode: codes.deviceCode, installId }, now);
      if (poll.status !== 'approved') throw new Error(poll.status);
      const result = await giveFirstLicence(tx, poll.activation, 'licence-test', now);
      if (result.status !== 'given') throw new Error(result.status);
      await consumeActivation(tx, poll.activation.id);
      return result.licence.tokenId;
    });
    return { installId, contact: (at: Date) => readTokenLicence(sql, token, at) };
  }

  /** Plays online for so many minutes in a row, one heartbeat for each. */
  async function play({ entitlementId }: Buyer, installId: string, from: Date, minutes: number) {
    const [who, sessionId] = [{ entitlementId, installId }, randomUUID()];
    await sql.begin(async (tx) => {
      const session = {
        sessionId,
        version: '1.0.0',
        platform: 'windows',
        startedAt: from,
      } as const;
      await startPlaySession(tx, who, session, from);
      for (let seq = 1; seq <= minutes; seq += 1) {
        const now = new Date(from.getTime() + seq * MINUTE);
        await addPlayedMinute(tx, who, { sessionId, seq }, now);
      }
    });
  }
  const send = ({ entitlementId }: Buyer, installId: string, from: Date, to: Date, now: Date) =>
    sql.begin((tx) =>
      addOfflinePlay(
        tx,
        { entitlementId, installId },
        [
          {
            sessionId: randomUUID(),
            version: '1.0.0',
            platform: 'windows',
            startedAt: from,
            endedAt: to,
            played: [{ from, to }],
          },
        ],
        now,
      ),
    );

  /** What somebody in the US is told who asks for their money back. */
  async function ask(who: Buyer, now: Date, askedAt: Date | null = null) {
    const order: Omit<RefundOrder, keyof Awaited<ReturnType<typeof refundPlay>>> = {
      paidAt: after(0),
      snapshot: snapshot('horror'),
      country: 'US',
      timeZone: null,
      withdrawalConsentAt: null,
      consentConfirmedAt: null,
      downloadedAt: after(0, 5),
      askedAt,
    };
    const known = await refundPlay(sql, who.entitlementId, askedAt, now);
    const { answer, reason } = refundEligibility({ ...order, ...known }, now);
    return `${answer}: ${reason}`;
  }

  it('AT-31 gives one after 119 heartbeats, and none after 120', async () => {
    const who = await buyer();
    const { installId } = await activate(who, after(0, 10));
    await play(who, installId, after(0, 10), 119);
    expect(await ask(who, after(0, 200))).toBe('refund: little_played');
    await play(who, installId, after(0, 180), 1);
    expect(await ask(who, after(0, 200))).toBe('decline: played_too_long');
  });

  it('AT-31 asks an activated game for its playtime, and hands over to a person after 48 hours', async () => {
    const who = await buyer();
    expect(await ask(who, after(1))).toBe('refund: never_activated');
    const { installId } = await activate(who, after(1));
    expect(await ask(who, after(1, 5))).toBe('sync: no_playtime');
    expect(await ask(who, after(3, 4), after(1, 5))).toBe('sync: no_playtime');
    expect(await ask(who, after(3, 5), after(1, 5))).toBe('review: no_playtime');
    // It is opened, and closed again within the minute.
    await play(who, installId, after(3, 6), 0);
    expect(await refundPlay(sql, who.entitlementId, after(1, 5), after(3, 6))).toMatchObject({
      played: { before: 0, since: 0 },
    });
  });

  it('takes play that lies ahead of our clock for no word at all', async () => {
    const who = await buyer();
    const { installId } = await activate(who, after(0));
    const [result] = await send(who, installId, after(2), after(2, 90), after(1));
    expect(result).toMatchObject({ status: 'rejected', refusal: 'in_future' });
    expect((await refundPlay(sql, who.entitlementId, null, after(1))).played).toBeNull();
    // Half of this one is over, so we know something.
    await send(who, installId, after(1, -30), after(1, 30), after(1));
    expect((await refundPlay(sql, who.entitlementId, null, after(1))).played).toEqual({
      before: 30,
      since: 0,
    });
  });

  it('leaves it to a person when a device told us of play that we could not count', async () => {
    /** Two minutes online, then hours without a connection, and back. */
    const afterwards = async (told: readonly (readonly [from: Date, to: Date])[]) => {
      const who = await buyer();
      const { installId } = await activate(who, after(0));
      await play(who, installId, after(0), 2);
      const now = after(0, 600);
      for (const [from, to] of told) await send(who, installId, from, to, now);
      const { refusedMinutes } = await refundPlay(sql, who.entitlementId, null, now);
      return [refusedMinutes, await ask(who, now)];
    };
    const evening = [after(0, 10), after(0, 70)] as const;
    // The clock is right, a day ahead, two days behind, and set back after each hour.
    expect(await afterwards([[after(0, 10), after(0, 190)]])).toEqual([
      0,
      'decline: played_too_long',
    ]);
    expect(await afterwards([[after(1, 10), after(1, 190)]])).toEqual([
      180,
      'review: unclear_playtime',
    ]);
    expect(await afterwards([[after(-2, 10), after(-2, 190)]])).toEqual([
      180,
      'review: unclear_playtime',
    ]);
    expect(await afterwards([evening, evening, evening])).toEqual([
      120,
      'review: unclear_playtime',
    ]);
    // Under the limit with all of it, there is nothing to look at.
    expect(await afterwards([[after(1, 10), after(1, 127)]])).toEqual([
      117,
      'refund: little_played',
    ]);
  });

  it('knows no playtime by a session of which no minute counted', async () => {
    const who = await buyer();
    const { installId } = await activate(who, after(0));
    await send(who, installId, after(-2), after(-2, 180), after(1));
    expect(await refundPlay(sql, who.entitlementId, null, after(1))).toMatchObject({
      ...{ played: null, refusedMinutes: 180 },
    });
    expect(await ask(who, after(1))).toBe('sync: no_playtime');
  });

  it('tells what was played before they asked from what came after, however late it is sent', async () => {
    const who = await buyer();
    const [desktop, laptop] = [await activate(who, after(0)), await activate(who, after(0))];
    const askedAt = new Date(after(2).getTime() + 30_000);
    await play(who, desktop.installId, after(2, -5), 10);
    const played = async () => (await refundPlay(sql, who.entitlementId, askedAt, after(3))).played;
    // Heartbeats at 11:56 to 11:59. The one at 12:00 is of the minute in which they asked.
    expect(await played()).toEqual({ before: 4, since: 6 });
    // The laptop had no connection then, and was played from 11:28 to 12:28. The ten minutes of
    // both count once.
    await send(who, laptop.installId, after(2, -32), after(2, 28), after(3));
    expect(await played()).toEqual({ before: 31, since: 29 });
    expect((await refundPlay(sql, who.entitlementId, null, after(3))).played).toEqual({
      before: 60,
      since: 0,
    });
  });

  it('waits for a device until its licence for offline play has run out, removed or not', async () => {
    const who = await buyer();
    const [desktop, laptop] = [await activate(who, after(0)), await activate(who, after(0, 1))];
    await play(who, desktop.installId, after(0, 2), 10);
    expect(await ask(who, after(0, 60))).toBe('refund: little_played');
    await desktop.contact(after(3));
    expect(await ask(who, after(3))).toBe('sync: not_synced');

    const [device] = await sql<{ id: string }[]>`
      SELECT id FROM devices WHERE install_id = ${laptop.installId}
    `;
    expect(
      await removeDevice(sql, { deviceId: device?.id ?? '', userId: who.userId }, after(3)),
    ).toBe(true);
    // Being turned away is no contact.
    await laptop.contact(after(3, 1));
    const waiting = { installId: laptop.installId, lastSeen: after(0, 1) };
    const known = async (now: Date) => {
      const { offlineDevices } = await refundPlay(sql, who.entitlementId, null, now);
      return offlineDevices.filter(({ installId }) => installId === laptop.installId);
    };
    expect(await known(after(3, 2))).toEqual([waiting]);
    const end = after(LICENCE_TOKEN_DAYS, 1);
    expect(await known(new Date(end.getTime() - 1))).toEqual([waiting]);
    expect(await known(end)).toEqual([]);

    // Activated again, it is heard from.
    await activate(who, after(4), laptop.installId);
    await desktop.contact(after(4));
    expect(await ask(who, after(4))).toBe('refund: little_played');
  });

  it('does not take contact under somebody else’s licence for contact under theirs', async () => {
    const [who, sibling] = [await buyer(), await buyer()];
    const shared = await activate(who, after(0));
    await play(who, shared.installId, after(0), 5);
    const again = await activate(sibling, after(1), shared.installId);
    await again.contact(after(3));
    const { offlineDevices } = await refundPlay(sql, who.entitlementId, null, after(3));
    expect(offlineDevices).toEqual([{ installId: shared.installId, lastSeen: after(0) }]);
    expect(await ask(who, after(3))).toBe('sync: not_synced');
  });
});
