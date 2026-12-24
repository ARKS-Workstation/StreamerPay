import { randomUUID } from 'node:crypto';

import { LICENCE_TOKEN_DAYS, REFRESH_TOKEN_DAYS } from '@sp/config';
import { newOpaqueToken } from '@sp/domain';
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
import {
  giveFirstLicence,
  pruneRefreshTokens,
  readTokenLicence,
  refreshLicence,
  type GivenLicence,
  type LicenceResult,
} from './licences';
import { useMigratedDatabase } from './test-helpers';

const SIGNER = 'licence-1a2b3c4d5e6f';

describe('licence and refresh tokens (plan 8.3, P11)', () => {
  const db = useMigratedDatabase();
  /** Two api processes: the application role, each with its own connections. */
  let sql: postgres.Sql;
  let other: postgres.Sql;
  const connect = () =>
    postgres(db.url, {
      prepare: false,
      max: 5,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  beforeAll(() => {
    [sql, other] = [connect(), connect()];
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(() => Promise.all([sql.end(), other.end()]));

  const days = (from: Date, count: number) => new Date(from.getTime() + count * 86_400_000);
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  interface Player {
    userId: string;
    entitlementId: string;
  }
  async function player(): Promise<Player> {
    const email = `${randomUUID()}@player.test`;
    const [user] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
    `;
    const [licence] = await db.sql<{ id: string }[]>`
      INSERT INTO entitlements (user_id, game_id, kind)
      SELECT ${user?.id ?? ''}, id, 'review' FROM games WHERE slug = 'horror'
      RETURNING id
    `;
    return { userId: user?.id ?? '', entitlementId: licence?.id ?? '' };
  }
  const setStatus = (client: postgres.Sql | postgres.TransactionSql, id: string, status: string) =>
    client`
      UPDATE entitlements
      SET status = ${status}, revoked_at = ${status === 'revoked' ? new Date() : null}
      WHERE id = ${id}
    `;

  /** An activation that someone has approved, ready for the game's next poll. */
  async function approved({ userId }: Player, installId: string = randomUUID()) {
    const codes = await sql.begin((tx) =>
      startActivation(tx, { game: 'horror', installId, platform: 'windows', deviceName: 'PC' }),
    );
    const [row] = await db.sql<{ id: string }[]>`
      SELECT id FROM device_codes WHERE user_code = ${codes?.userCode ?? ''} AND status = 'pending'
    `;
    expect(await approveActivation(sql, { activationId: row?.id ?? '', userId })).toEqual({
      status: 'approved',
    });
    return { deviceCode: codes?.deviceCode ?? '', installId };
  }
  const exchange = (
    code: { deviceCode: string; installId: string },
    now = new Date(),
    client = sql,
  ): Promise<LicenceResult> =>
    client.begin(async (tx) => {
      const poll = await pollActivation(tx, code, now);
      if (poll.status !== 'approved') throw new Error(poll.status);
      const result = await giveFirstLicence(tx, poll.activation, SIGNER, now);
      if (result.status === 'given') await consumeActivation(tx, poll.activation.id);
      return result;
    });
  const given = (result: LicenceResult): GivenLicence => {
    if (result.status !== 'given') throw new Error(result.status);
    return result.licence;
  };
  /** Activates an install from start to end. */
  const activate = async (who: Player, installId?: string, now?: Date) =>
    given(await exchange(await approved(who, installId), now));
  const refresh = (
    { refreshToken, installId }: { refreshToken: string; installId: string },
    now = new Date(),
    client = sql,
  ): Promise<LicenceResult> =>
    client.begin((tx) => refreshLicence(tx, { refreshToken, installId }, SIGNER, now));
  const statusOf = async ({ tokenId }: GivenLicence) =>
    (await readTokenLicence(sql, tokenId))?.status;
  const deviceOf = async (installId: string) => {
    const [row] = await db.sql<{ id: string; last_seen: Date; removed_at: Date | null }[]>`
      SELECT id, last_seen, removed_at FROM devices WHERE install_id = ${installId}
    `;
    if (!row) throw new Error('no such device');
    return row;
  };

  describe('the first tokens', () => {
    it('are for 30 days, and the database has no refresh token in the clear', async () => {
      const who = await player();
      // Three quarters into a second, which a JWT cannot say.
      const second = new Date(Math.floor(Date.now() / 1000) * 1000);
      const now = new Date(second.getTime() + 750);
      const installId = randomUUID();
      const code = await approved(who, installId);
      const licence = given(await exchange(code, now));
      expect(licence).toEqual({
        tokenId: expect.any(String) as string,
        issuedAt: second,
        expiresAt: days(second, LICENCE_TOKEN_DAYS),
        entitlementId: who.entitlementId,
        game: 'horror',
        kind: 'review',
        installId,
        refreshToken: expect.stringMatching(/^spr_[A-Za-z0-9_-]{64}$/) as string,
      });
      const [token] = await db.sql`SELECT * FROM licence_tokens WHERE jti = ${licence.tokenId}`;
      expect(token).toEqual({
        jti: licence.tokenId,
        kid: SIGNER,
        entitlement_id: who.entitlementId,
        install_id: installId,
        issued_at: licence.issuedAt,
        expires_at: licence.expiresAt,
        revoked_at: null,
      });
      const kept = await db.sql`
        SELECT t.* FROM refresh_tokens t JOIN devices d ON d.id = t.device_id
        WHERE d.install_id = ${installId}
      `;
      expect(kept).toHaveLength(1);
      expect(kept[0]?.expires_at).toEqual(days(now, REFRESH_TOKEN_DAYS));
      expect(JSON.stringify(kept)).not.toContain(licence.refreshToken.slice(26));
    });

    it('end the ones the device had before', async () => {
      const who = await player();
      const before = await activate(who);
      const after = await activate(who, before.installId);
      expect(await statusOf(before)).toBe('revoked');
      expect(await statusOf(after)).toBe('active');
      // An old token of an earlier activation is only old. It does not end the new ones.
      expect(await refresh(before)).toEqual({ status: 'refused' });
      expect(await statusOf(after)).toBe('active');
      expect(await refresh(after)).toMatchObject({ status: 'given' });
    });

    it('need the place and the licence the approval was for', async () => {
      const [who, stranger] = [await player(), await player()];
      // Removed before the game asked.
      const removed = await approved(who);
      const { id } = await deviceOf(removed.installId);
      expect(await removeDevice(sql, { deviceId: id, userId: who.userId })).toBe(true);
      expect(await exchange(removed)).toEqual({ status: 'refused' });
      // Approved again by someone else before the game asked: the first approval is void.
      const first = await approved(who);
      const second = await approved(stranger, first.installId);
      expect(await exchange(first)).toEqual({ status: 'refused' });
      expect(given(await exchange(second)).entitlementId).toBe(stranger.entitlementId);
      // Refunded or on hold before the game asked. The code is still there when the hold ends.
      const held = await approved(who);
      await setStatus(db.sql, who.entitlementId, 'suspended');
      expect(await exchange(held)).toEqual({ status: 'suspended' });
      await setStatus(db.sql, who.entitlementId, 'revoked');
      expect(await exchange(held)).toEqual({ status: 'ended' });
      await setStatus(db.sql, who.entitlementId, 'active');
      expect(await exchange(held)).toMatchObject({ status: 'given' });
    });
  });

  describe('refreshing', () => {
    it('gives the next tokens, for the same install and licence', async () => {
      const who = await player();
      const first = await activate(who);
      const next = given(await refresh(first, days(first.issuedAt, 1)));
      expect(next).toMatchObject({
        issuedAt: days(first.issuedAt, 1),
        expiresAt: days(first.issuedAt, 1 + LICENCE_TOKEN_DAYS),
        entitlementId: who.entitlementId,
        installId: first.installId,
      });
      expect(next.tokenId).not.toBe(first.tokenId);
      expect(next.refreshToken).not.toBe(first.refreshToken);
      // The licence token before it is not withdrawn: a request with it may be on its way.
      expect(await statusOf(first)).toBe('active');
    });

    it('works again with the same token while the answer may have been lost', async () => {
      const first = await activate(await player());
      const lost = given(await refresh(first));
      const again = given(await refresh(first));
      expect(again.refreshToken).not.toBe(lost.refreshToken);
      const next = given(await refresh(again));
      expect(await refresh(next)).toMatchObject({ status: 'given' });
    });

    it('succeeds twice at the same moment, on two api processes', async () => {
      for (let round = 0; round < 6; round += 1) {
        const first = await activate(await player());
        const [a, b] = await Promise.all([
          refresh(first, new Date(), sql),
          refresh(first, new Date(), other),
        ]);
        const [one, two] = [given(a), given(b)];
        expect(one.refreshToken).not.toBe(two.refreshToken);
        expect(await statusOf(one)).toBe('active');
        expect(await statusOf(two)).toBe('active');
        // The game kept one of them, and goes on with it.
        const kept = round % 2 === 0 ? one : two;
        expect(await refresh(kept)).toMatchObject({ status: 'given' });
      }
    });

    it('ends every token of the device when a replaced one is used: it was stolen', async () => {
      const who = await player();
      const [stolen, elsewhere] = [await activate(who), await activate(who)];
      const second = given(await refresh(stolen));
      const third = given(await refresh(second));
      const device = await deviceOf(stolen.installId);

      expect(await refresh(stolen)).toEqual({ status: 'stolen', deviceId: device.id });
      // Neither the thief nor the player goes on, and nobody has to guess which is which.
      for (const token of [stolen, second, third]) {
        expect(await statusOf(token)).toBe('revoked');
        expect(await refresh(token)).toEqual({ status: 'refused' });
      }
      // The player's other device plays on, and this one has kept its place.
      expect(await statusOf(elsewhere)).toBe('active');
      expect(await refresh(elsewhere)).toMatchObject({ status: 'given' });
      expect((await deviceOf(stolen.installId)).removed_at).toBeNull();
      const back = await activate(who, stolen.installId);
      expect(await refresh(back)).toMatchObject({ status: 'given' });
    });

    it('catches a thief who refreshes before the game does', async () => {
      const first = await activate(await player());
      // Both used the same token once, so each has a next one. The second to use it is caught.
      const [thief, game] = [given(await refresh(first)), given(await refresh(first))];
      const thiefNext = given(await refresh(thief));
      expect(await refresh(game)).toMatchObject({ status: 'stolen' });
      expect(await refresh(thiefNext)).toEqual({ status: 'refused' });
      expect(await statusOf(thiefNext)).toBe('revoked');
    });

    it('refuses what is not a refresh token of this install, and leaves the real one alone', async () => {
      const [first, stranger] = [await activate(await player()), await activate(await player())];
      const { refreshToken, installId } = first;
      const wrong: Parameters<typeof refresh>[0][] = [
        { refreshToken: newOpaqueToken('refresh_token').token, installId },
        // Another secret behind the right ID, as if someone had read it in the database.
        { refreshToken: refreshToken.slice(0, 26) + stranger.refreshToken.slice(26), installId },
        { refreshToken: refreshToken.replace('spr_', 'spd_'), installId },
        { refreshToken: 'example.refresh.refresh', installId },
        { refreshToken, installId: randomUUID() },
        { refreshToken, installId: stranger.installId },
      ];
      for (const attempt of wrong) expect(await refresh(attempt)).toEqual({ status: 'refused' });
      const capitals = { refreshToken, installId: installId.toUpperCase() };
      expect(await refresh(capitals)).toMatchObject({ status: 'given' });
    });

    it('ends after a year without use, and starts a new year with each', async () => {
      const start = new Date();
      const first = await activate(await player(), undefined, start);
      expect(await refresh(first, days(start, REFRESH_TOKEN_DAYS))).toEqual({ status: 'refused' });
      const late = days(start, REFRESH_TOKEN_DAYS - 1);
      const next = given(await refresh(first, late));
      expect(await refresh(next, days(late, REFRESH_TOKEN_DAYS - 1))).toMatchObject({
        status: 'given',
      });
    });
  });

  describe('when the licence or the device changes', () => {
    it('gives nothing for a refunded licence, and goes on when it is restored', async () => {
      const who = await player();
      const old = await activate(who);
      const first = await activate(who, old.installId);
      await setStatus(sql, who.entitlementId, 'suspended');
      expect(await statusOf(first)).toBe('suspended');
      expect(await refresh(first)).toEqual({ status: 'suspended' });
      await setStatus(sql, who.entitlementId, 'revoked');
      expect(await statusOf(first)).toBe('ended');
      expect(await refresh(first)).toEqual({ status: 'ended' });
      // Also where the token itself had ended before: asking for another would be no use.
      expect(await statusOf(old)).toBe('ended');
      // The refund failed, or the dispute was won (plan 5.5, 6.7): the player never notices.
      await setStatus(sql, who.entitlementId, 'active');
      expect(await statusOf(first)).toBe('active');
      expect(await refresh(first)).toMatchObject({ status: 'given' });
    });

    it('takes the tokens of a removed device, and only those', async () => {
      const who = await player();
      const [removed, kept] = [await activate(who), await activate(who)];
      const next = given(await refresh(removed));
      const { id } = await deviceOf(removed.installId);
      expect(await removeDevice(sql, { deviceId: id, userId: who.userId })).toBe(true);
      for (const token of [removed, next]) {
        expect(await statusOf(token)).toBe('revoked');
        expect(await refresh(token)).toEqual({ status: 'refused' });
      }
      expect(await statusOf(kept)).toBe('active');
      // Back again, with new tokens. The old ones stay ended.
      const back = await activate(who, removed.installId);
      expect(await statusOf(back)).toBe('active');
      expect(await statusOf(next)).toBe('revoked');
    });

    it('takes the tokens of an install that someone else activates', async () => {
      const [who, stranger] = [await player(), await player()];
      const first = await activate(who);
      const code = await approved(stranger, first.installId);
      expect(await statusOf(first)).toBe('revoked');
      expect(await refresh(first)).toEqual({ status: 'refused' });
      expect(given(await exchange(code)).entitlementId).toBe(stranger.entitlementId);
    });

    /** Runs `second` while the transaction of `first` is open, and checks that it waits. */
    async function overlapping<First, Second>(
      first: (tx: postgres.TransactionSql) => Promise<First>,
      second: () => Promise<Second>,
    ): Promise<[First, Second]> {
      let later: Promise<Second> | undefined;
      let done = false;
      const result = await sql.begin(async (tx) => {
        const answer = await first(tx);
        later = second().finally(() => (done = true));
        // Handled below; it must not count as unhandled while this transaction is open.
        later.catch(() => undefined);
        await pause(120);
        expect(done).toBe(false);
        return answer;
      });
      if (!later) throw new Error('never started');
      return [result as First, await later];
    }

    it('never gives a token past a refund at the same moment', async () => {
      const who = await player();
      const first = await activate(who);
      // The refund first: the refresh waits for it, and hears of it.
      const [, refused] = await overlapping(
        (tx) => setStatus(tx, who.entitlementId, 'revoked'),
        () => refresh(first, new Date(), other),
      );
      expect(refused).toEqual({ status: 'ended' });
      await setStatus(sql, who.entitlementId, 'active');
      // The refresh first: the refund waits, and the new token is refused from then on.
      const [result] = await overlapping(
        (tx) => refreshLicence(tx, first, SIGNER),
        () => setStatus(other, who.entitlementId, 'revoked'),
      );
      expect(await statusOf(given(result))).toBe('ended');
    });

    it('never leaves a token behind when the device is removed at the same moment', async () => {
      const who = await player();
      const first = await activate(who);
      const { id } = await deviceOf(first.installId);
      const remove = () => removeDevice(other, { deviceId: id, userId: who.userId });
      const [result, removed] = await overlapping(
        (tx) => refreshLicence(tx, first, SIGNER),
        remove,
      );
      expect(removed).toBe(true);
      const next = given(result);
      expect(await statusOf(next)).toBe('revoked');
      expect(await refresh(next)).toEqual({ status: 'refused' });
      // The removal first, against a refresh and against the first tokens.
      const back = await activate(who, first.installId);
      const [, refused] = await overlapping(
        (tx) => tx`UPDATE devices SET removed_at = now() WHERE id = ${id}`,
        () => refresh(back, new Date(), other),
      );
      expect(refused).toEqual({ status: 'refused' });
      const code = await approved(who, first.installId);
      const [, neither] = await overlapping(
        (tx) => tx`UPDATE devices SET removed_at = now() WHERE id = ${id}`,
        () => exchange(code, new Date(), other),
      );
      expect(neither).toEqual({ status: 'refused' });
    });

    it('keeps refreshes, approvals, removals and refunds from ever locking each other up', async () => {
      const [who, stranger] = [await player(), await player()];
      const first = await activate(who);
      const { id } = await deviceOf(first.installId);
      const codes = await Promise.all(
        [who, stranger, who, stranger].map((one) => approved(one, first.installId)),
      );
      const errors: unknown[] = [];
      const work: (() => Promise<unknown>)[] = [
        ...codes.map((code) => () => exchange(code)),
        ...Array.from({ length: 6 }, () => () => refresh(first)),
        ...Array.from(
          { length: 4 },
          () => () => removeDevice(other, { deviceId: id, userId: who.userId }),
        ),
        ...['suspended', 'active', 'revoked', 'active'].map(
          (status) => () => setStatus(other, who.entitlementId, status),
        ),
      ];
      await Promise.all(
        work.map((one) =>
          one().catch((error: unknown) => {
            // An exchange of a code that was used, or refused, is not what this is about.
            if ((error as { code?: string }).code) errors.push(error);
          }),
        ),
      );
      expect(errors).toEqual([]);
    });
  });

  describe('the database', () => {
    it('issues nothing for a licence that is ending, whoever asks', async () => {
      const who = await player();
      const insert = (client: postgres.Sql) => client`
        INSERT INTO licence_tokens (jti, kid, entitlement_id, install_id, expires_at)
        VALUES (${randomUUID()}, ${SIGNER}, ${who.entitlementId}, ${randomUUID()}, now() + interval '1 day')
      `;
      await insert(sql);
      let answer: Promise<unknown> = Promise.resolve();
      await sql.begin(async (tx) => {
        await setStatus(tx, who.entitlementId, 'revoked');
        answer = insert(other).then(
          () => 'issued',
          (error: Error) => error.message,
        );
        await pause(120);
      });
      expect(await answer).toMatch(/only for an active entitlement/);
    });

    it('keeps what became of a refresh token, and the application cannot rewrite one', async () => {
      const first = await activate(await player());
      const { id: deviceId } = await deviceOf(first.installId);
      await refresh(first);
      for (const change of [
        sql`UPDATE refresh_tokens SET used_at = NULL WHERE device_id = ${deviceId} AND used_at IS NOT NULL`,
        sql`UPDATE refresh_tokens SET used_at = now() + interval '1 day' WHERE device_id = ${deviceId} AND used_at IS NOT NULL`,
        db.sql`UPDATE refresh_tokens SET expires_at = 'infinity' WHERE device_id = ${deviceId}`,
      ]) {
        await expect(change).rejects.toThrow(/used, superseded and revoked once each/);
      }
      await expect(
        sql`UPDATE refresh_tokens SET token_hash = ${'a'.repeat(64)} WHERE device_id = ${deviceId}`,
      ).rejects.toThrow(/permission denied/);
    });
  });

  it('notes when a device was last seen, at most once a minute', async () => {
    const first = await activate(await player());
    const { last_seen: activated } = await deviceOf(first.installId);
    const at = (seconds: number) => new Date(activated.getTime() + seconds * 1000);
    const seen = async (now: Date) => {
      expect(await readTokenLicence(sql, first.tokenId, now)).toMatchObject({ status: 'active' });
      return (await deviceOf(first.installId)).last_seen;
    };
    expect(await seen(at(59))).toEqual(activated);
    expect(await seen(at(61))).toEqual(at(61));
    expect(await seen(at(100))).toEqual(at(61));
    // A server whose clock is behind does not take it back, nor one that is slower to write.
    expect(await seen(at(-500))).toEqual(at(61));
    for (let round = 1; round <= 5; round += 1) {
      await Promise.all([seen(at(round * 500)), seen(at(round * 500 - 100))]);
      expect((await deviceOf(first.installId)).last_seen).toEqual(at(round * 500));
    }
    expect(await readTokenLicence(sql, randomUUID())).toBeNull();
  });

  it('deletes refresh tokens once they have expired', async () => {
    const now = new Date();
    const first = await activate(await player(), undefined, days(now, -REFRESH_TOKEN_DAYS - 1));
    const second = await activate(await player(), undefined, days(now, -REFRESH_TOKEN_DAYS + 1));
    expect(await pruneRefreshTokens(sql, now)).toBe(1);
    expect(await refresh(first, now)).toEqual({ status: 'refused' });
    expect(await refresh(second, now)).toMatchObject({ status: 'given' });
  });
});
