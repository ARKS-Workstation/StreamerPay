import { createPrivateKey, randomUUID } from 'node:crypto';

import { FileStore, GAME, type TestKey, type World } from '@sp/conformance';
import {
  approveActivation,
  denyActivation,
  playedMinutes,
  publishRelease,
  registerRelease,
  removeDevice,
} from '@sp/db';
import { SigningKey } from '@sp/domain';
import { buildManifest, buildObjectKey, signManifest } from '@sp/domain/game';

import { useGameApi, type TestLicence } from './test-helpers';

const YEAR = 365 * 86_400_000;

/**
 * The world of the conformance suite with the real API in it, on a test database (plan 8.6). The
 * company's keys take no part: the TEST keys sign, as in the mock. Only the storage for files is
 * the suite's own.
 */
export function useRealWorld(keys: readonly TestKey[]): World {
  const files = new FileStore();
  const eula = { version: '', url: 'https://streamerpay.example/terms/game-licence' };
  const signer = (kid: string) => {
    const { jwk } = keys.find((key) => key.kid === kid) ?? {};
    if (!jwk) throw new Error(`there is no ${kid}`);
    return new SigningKey(kid, createPrivateKey({ key: jwk, format: 'jwk' }));
  };
  const key = signer('TEST-licence-current');
  const releaseKey = signer('TEST-release-current');
  const api = useGameApi({ key, eula, builds: files, crashLogs: files });
  const { clock, db } = api;
  let person: TestLicence = { userId: '', entitlementId: '', gameId: '' };
  let visits = 0;

  /** The activation that waits under a user code, for the person to decide about. */
  async function waiting(userCode: string) {
    const [code] = await db.sql<{ id: string }[]>`
      SELECT id FROM device_codes WHERE user_code = ${userCode} ORDER BY created_at DESC LIMIT 1
    `;
    return { activationId: code?.id ?? '', userId: person.userId };
  }
  const insist = (status: string, wanted: string) => {
    if (status !== wanted) throw new Error(`the activation is ${status}, and not ${wanted}`);
  };

  return {
    issuer: 'streamerpay-test',
    get now() {
      return clock.now;
    },
    set now(to) {
      clock.now = to;
    },

    async reset({ kind, now, files: base }) {
      clock.now = now;
      files.base = base;
      eula.version = '1.2.0';
      visits += 1;
      for (const table of ['downloads', 'releases', 'crash_reports']) {
        await db.sql`DELETE FROM ${db.sql(table)}`;
      }
      person = await api.licence(kind);
    },

    async answer({ method, path, headers, body }) {
      if (!path.startsWith('/v1/')) return files.answer({ method, path, headers, body }, clock.now);
      const answer = await api.process().app.inject({
        method: method as 'GET',
        url: path,
        headers: { ...headers, 'do-connecting-ip': `198.51.100.${visits % 250}` },
        ...(body.length > 0 ? { payload: body } : {}),
      });
      return {
        status: answer.statusCode,
        // Node dates an answer by this machine's clock, and the time here is the world's.
        headers: Object.fromEntries(
          Object.entries(answer.headers)
            .filter(([name]) => name !== 'date')
            .map(([name, value]) => [name, String(value)]),
        ),
        body: answer.rawPayload,
      };
    },

    async approve(userCode) {
      const { status } = await approveActivation(db.sql, await waiting(userCode), clock.now);
      insist(status, 'approved');
    },
    async turnDown(userCode) {
      const { status } = await denyActivation(db.sql, await waiting(userCode), clock.now);
      insist(status, 'denied');
    },
    async removeDevice() {
      const { entitlementId, userId } = person;
      const devices = await db.sql<{ id: string }[]>`
        SELECT id FROM devices WHERE entitlement_id = ${entitlementId} AND removed_at IS NULL
      `;
      for (const { id } of devices) {
        await removeDevice(db.sql, { deviceId: id, userId }, clock.now);
      }
    },
    async endLicence() {
      await db.sql`
        UPDATE entitlements SET status = 'revoked', revoked_at = ${clock.now}
        WHERE id = ${person.entitlementId}
      `;
    },
    async restoreLicence() {
      await db.sql`
        UPDATE entitlements SET status = 'active', revoked_at = NULL
        WHERE id = ${person.entitlementId}
      `;
    },
    async changeEula(version) {
      eula.version = version;
    },

    async publish({ version, manifestSeq, required = false, minSupported = '1.0.0', notes = '' }) {
      const now = clock.now;
      const build = {
        ...{ game: GAME, platform: 'windows' as const, channel: 'stable' as const },
        ...{ version, manifestSeq, required, minSupported, sha256: 'ab'.repeat(32) },
      };
      const expiresAt = new Date(now.getTime() + YEAR);
      const manifest = buildManifest({
        ...build,
        size: 1_000_000,
        notes,
        issuedAt: now,
        expiresAt,
      });
      const signed = signManifest(manifest, releaseKey);
      const registered = await registerRelease(
        db.sql,
        {
          ...build,
          ...{ sizeBytes: 1_000_000, objectKey: buildObjectKey(build, 'exe'), manifest },
          ...{ signature: Buffer.from(signed.sig_b64, 'base64'), keyId: signed.key_id },
        },
        { founderId: randomUUID(), releaseTokenId: randomUUID(), now },
      );
      if (registered.status !== 'registered') throw new Error(registered.status);
      const { id: releaseId } = registered;
      await db.sql`UPDATE releases SET hash_verified_at = ${now} WHERE id = ${releaseId}`;
      const by = { founderId: randomUUID(), reason: 'Conformance', now };
      const { status } = await publishRelease(db.sql, { releaseId, ...by });
      if (status !== 'published') throw new Error(status);
    },

    async setBadge({ enabled, saleFlash }) {
      await db.sql`
        INSERT INTO badge_settings (creator_id, enabled, sale_flash)
        SELECT id, ${enabled}, ${saleFlash} FROM creators WHERE user_id = ${person.userId}
        ON CONFLICT (creator_id)
        DO UPDATE SET enabled = EXCLUDED.enabled, sale_flash = EXCLUDED.sale_flash
      `;
    },
    async sell() {
      await db.sql`
        INSERT INTO sale_events (creator_id, game_id, kind, is_test, created_at)
        SELECT id, ${person.gameId}, 'sale', false, ${clock.now}
        FROM creators WHERE user_id = ${person.userId}
      `;
    },

    playedMinutes: () => playedMinutes(db.sql, person.entitlementId),
    async chapters() {
      const events = await db.sql<{ chapter_id: string }[]>`
        SELECT chapter_id FROM game_events WHERE entitlement_id = ${person.entitlementId}
      `;
      return events.map(({ chapter_id }) => chapter_id);
    },
    async crashes() {
      return db.sql<{ id: string; signatureHash: string }[]>`
        SELECT id, signature_hash AS "signatureHash" FROM crash_reports ORDER BY created_at, id
      `;
    },
  };
}
