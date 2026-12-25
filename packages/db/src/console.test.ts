import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { hashSessionToken } from '@sp/domain';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  consumeChallenge,
  founderPasskeys,
  founderShortcuts,
  insertPasskey,
  issueConsoleInvite,
  issueRecoveryLink,
  listFounders,
  liveFounder,
  pruneWebauthnChallenges,
  recordPasskeyUse,
  RecoveryTargetError,
  setFounderShortcuts,
  signInPasskey,
  storeChallenge,
  usableLink,
  useLink,
} from './console';
import { useMigratedDatabase } from './test-helpers';

const challenge = () => randomBytes(32).toString('base64url');
const credentialId = () => randomBytes(32).toString('base64url');

describe('ops-console sign-in records (plan 3.4 Auth, 3.9)', () => {
  const db = useMigratedDatabase();
  let app: postgres.Sql;
  let count = 0;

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

  const invite = async (at = new Date('2027-06-01T09:00:00Z')) => {
    count += 1;
    return issueConsoleInvite(db.sql, { email: ` Owner.${count}@Example.test `, now: at });
  };

  const passkey = (userId: string, id = credentialId()) => ({
    id,
    userId,
    publicKey: randomBytes(77),
    signCount: 0,
    transports: ['internal', 'hybrid', 'made-up'],
    deviceType: 'multiDevice' as const,
    backedUp: true,
    name: 'Laptop',
  });

  it('invites a founder through the privileged connection, audited, with a one-time link', async () => {
    const at = new Date('2027-06-01T09:00:00Z');
    const first = await invite(at);
    expect(first.newAccount).toBe(true);
    expect(first.email).toBe(`owner.${count}@example.test`);
    expect(first.expiresAt).toEqual(new Date('2027-06-02T09:00:00Z'));
    expect(await liveFounder(app, first.userId)).toEqual({
      userId: first.userId,
      email: first.email,
    });
    const link = await usableLink(app, first.token, at);
    expect(link).toMatchObject({ userId: first.userId, kind: 'invite' });
    const [stored] =
      await db.sql`SELECT * FROM console_registration_links WHERE user_id = ${first.userId}`;
    expect(JSON.stringify(stored)).not.toContain(first.token);
    const audit = await db.sql<
      { actor: string; action: string; after: { founderAdded: boolean } }[]
    >`
      SELECT actor, action, after FROM audit_log WHERE entity = ${`founder:${first.userId}`}
    `;
    expect(audit).toEqual([
      expect.objectContaining({
        actor: 'system:console-invite',
        action: 'console.invite',
        after: expect.objectContaining({ founderAdded: true }),
      }),
    ]);

    // Inviting the same person again finds the account and issues a fresh link.
    const again = await issueConsoleInvite(db.sql, { email: first.email, now: at });
    expect(again).toMatchObject({ userId: first.userId, newAccount: false, founderAdded: false });
    expect(again.token).not.toBe(first.token);

    // An alias of an existing account (here Gmail dots, a plus-tag and googlemail.com) makes that
    // account a founder, and the invite names the account's own address.
    await db.sql`
      INSERT INTO users (email, email_normalized) VALUES ('jane.doe@gmail.com', 'janedoe@gmail.com')
    `;
    const alias = await issueConsoleInvite(db.sql, {
      email: 'JaneDoe+ops@googlemail.com',
      now: at,
    });
    expect(alias).toMatchObject({
      email: 'jane.doe@gmail.com',
      typedEmail: 'janedoe+ops@googlemail.com',
      newAccount: false,
      founderAdded: true,
    });
    const [aliasAudit] = await db.sql<{ after: { email: string } }[]>`
      SELECT after FROM audit_log WHERE entity = ${`founder:${alias.userId}`}
    `;
    expect(aliasAudit?.after.email).toBe('jane.doe@gmail.com');

    // Only the privileged connection can: the application role cannot become the owner role.
    const [membership] = await db.sql<{ member: boolean }[]>`
      SELECT pg_has_role('sp_app', 'sp_migrator', 'MEMBER') AS member
    `;
    expect(membership?.member).toBe(false);
  });

  it('refuses a used, expired or unknown link, and a link used twice at once', async () => {
    const { token } = await invite();
    const at = new Date('2027-06-01T10:00:00Z');
    expect(await usableLink(app, 'not-a-token', at)).toBeNull();
    expect(await usableLink(app, randomBytes(32).toString('base64url'), at)).toBeNull();
    expect(await usableLink(app, token, new Date('2027-06-02T09:00:00Z'))).toBeNull();

    const tokenHash = hashSessionToken(token);
    const results = await Promise.all([
      useLink(app, tokenHash, at),
      useLink(app, tokenHash, at),
      useLink(app, tokenHash, at),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await usableLink(app, token, at)).toBeNull();
    await expect(
      app`UPDATE console_registration_links SET used_at = NULL WHERE token_hash = ${tokenHash}`,
    ).rejects.toThrow(/stays used/);
    // An expired link cannot be used either.
    const later = await invite();
    expect(
      await useLink(app, hashSessionToken(later.token), new Date('2027-06-03T00:00:00Z')),
    ).toBe(false);
    // A deleted account's link stops working.
    const gone = await invite();
    await db.sql`UPDATE users SET deleted_at = now() WHERE id = ${gone.userId}`;
    expect(await usableLink(app, gone.token, at)).toBeNull();
  });

  it('uses each challenge once, for its purpose, before it expires', async () => {
    const { userId } = await invite();
    const at = new Date('2027-06-01T09:00:00Z');
    const signIn = challenge();
    await storeChallenge(app, { challenge: signIn, purpose: 'authentication', now: at });
    expect(await consumeChallenge(app, signIn, 'registration', at)).toBeNull();
    expect(await consumeChallenge(app, signIn, 'authentication', at)).toEqual({
      ...{ purpose: 'authentication', userId: null, linkTokenHash: null, action: null },
    });
    expect(await consumeChallenge(app, signIn, 'authentication', at)).toBeNull();

    // One that confirms a change says which, and the database takes no other with a change.
    const confirming = {
      challenge: challenge(),
      purpose: 'confirmation' as const,
      userId,
      now: at,
    };
    await storeChallenge(app, { ...confirming, action: 'payout_batch.approve:1' });
    expect(await consumeChallenge(app, confirming.challenge, 'authentication', at)).toBeNull();
    expect(await consumeChallenge(app, confirming.challenge, 'confirmation', at)).toMatchObject({
      ...{ purpose: 'confirmation', userId, action: 'payout_batch.approve:1' },
    });
    for (const wrong of [
      { ...confirming, challenge: challenge() },
      { ...confirming, challenge: challenge(), action: 'x', userId: null },
      { challenge: challenge(), purpose: 'authentication' as const, action: 'x', now: at },
    ]) {
      await expect(storeChallenge(app, wrong)).rejects.toMatchObject({ code: '23514' });
    }

    const late = challenge();
    await storeChallenge(app, { challenge: late, purpose: 'registration', userId, now: at });
    expect(
      await consumeChallenge(app, late, 'registration', new Date(at.getTime() + 5 * 60_000)),
    ).toBeNull();

    const racing = challenge();
    await storeChallenge(app, { challenge: racing, purpose: 'registration', userId, now: at });
    const raced = await Promise.all(
      [1, 2, 3].map(() => consumeChallenge(app, racing, 'registration', at)),
    );
    expect(raced.filter(Boolean)).toHaveLength(1);
    expect(await consumeChallenge(app, 'short', 'registration', at)).toBeNull();

    // A registration challenge must name a founder; a sign-in challenge must not.
    const nonFounder = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES ('fan@example.test', 'fan@example.test')
      RETURNING id
    `;
    await expect(
      storeChallenge(app, {
        challenge: challenge(),
        purpose: 'registration',
        userId: nonFounder[0]?.id ?? '',
        now: at,
      }),
    ).rejects.toThrow(/foreign key/);
    await expect(
      storeChallenge(app, { challenge: challenge(), purpose: 'authentication', userId, now: at }),
    ).rejects.toThrow(/check constraint/);
    await expect(
      storeChallenge(app, { challenge: challenge(), purpose: 'registration', now: at }),
    ).rejects.toThrow(/check constraint/);

    expect(await pruneWebauthnChallenges(app, new Date('2027-06-03T00:00:00Z'))).toBeGreaterThan(0);
    const [left] = await db.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM webauthn_challenges WHERE expires_at < '2027-06-02T00:00:00Z'
    `;
    expect(left?.n).toBe(0);
  });

  it('keeps passkeys to founders, their counters moving forward and revocation final', async () => {
    const { userId } = await invite();
    const at = new Date('2027-06-01T09:00:00Z');
    const key = passkey(userId);
    await insertPasskey(app, key, at);
    const [stored] = await founderPasskeys(app, userId);
    expect(stored).toMatchObject({ id: key.id, signCount: 0, transports: ['internal', 'hybrid'] });
    expect(Buffer.from(stored?.publicKey ?? [])).toEqual(key.publicKey);
    expect((await signInPasskey(app, key.id))?.userId).toBe(userId);

    // Only founders hold passkeys, and an ID is registered once.
    const [fan] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES ('fan2@example.test', 'fan2@example.test')
      RETURNING id
    `;
    await expect(insertPasskey(app, passkey(fan?.id ?? ''), at)).rejects.toThrow(/foreign key/);
    await expect(insertPasskey(app, { ...key, name: 'Again' }, at)).rejects.toThrow(
      /duplicate key/,
    );

    // Counters: forward only; 0 stays allowed for authenticators that keep none.
    expect(await recordPasskeyUse(app, key.id, 0, at)).toBe(true);
    expect(await recordPasskeyUse(app, key.id, 5, at)).toBe(true);
    expect(await recordPasskeyUse(app, key.id, 5, at)).toBe(false);
    expect(await recordPasskeyUse(app, key.id, 3, at)).toBe(false);
    expect(await recordPasskeyUse(app, key.id, 0, at)).toBe(false);
    await expect(
      app`UPDATE passkey_credentials SET sign_count = 1 WHERE id = ${key.id}`,
    ).rejects.toThrow(/never goes back/);
    await expect(
      app`UPDATE passkey_credentials SET user_id = user_id WHERE id = ${key.id}`,
    ).rejects.toThrow(/permission denied/);
    await expect(
      app`UPDATE passkey_credentials SET public_key = public_key WHERE id = ${key.id}`,
    ).rejects.toThrow(/permission denied/);
    await expect(app`DELETE FROM passkey_credentials WHERE id = ${key.id}`).rejects.toThrow(
      /permission denied/,
    );

    await app`UPDATE passkey_credentials SET revoked_at = ${at} WHERE id = ${key.id}`;
    expect(await signInPasskey(app, key.id)).toBeNull();
    expect(await founderPasskeys(app, userId)).toEqual([]);
    expect(await recordPasskeyUse(app, key.id, 9, at)).toBe(false);
    await expect(
      app`UPDATE passkey_credentials SET revoked_at = NULL WHERE id = ${key.id}`,
    ).rejects.toThrow(/stays revoked/);
    expect(await signInPasskey(app, 'short')).toBeNull();

    // Counters are unsigned 32-bit: values from 2^31 up are stored and compared as bigint.
    const big = passkey(userId);
    await insertPasskey(app, { ...big, signCount: 2_147_483_647 }, at);
    expect(await recordPasskeyUse(app, big.id, 2_147_483_648, at)).toBe(true);
    expect(await recordPasskeyUse(app, big.id, 4_294_967_295, at)).toBe(true);
    expect(await recordPasskeyUse(app, big.id, 4_294_967_295, at)).toBe(false);
    expect((await signInPasskey(app, big.id))?.signCount).toBe(4_294_967_295);
  });

  it('issues a recovery link only from one owner to another, audited with the reason', async () => {
    const owner = await invite();
    const other = await invite();
    const at = new Date('2027-06-01T12:00:00Z');
    const link = await issueRecoveryLink(app, {
      issuerId: owner.userId,
      targetUserId: other.userId,
      reason: 'Lost both passkeys with a stolen laptop',
      now: at,
    });
    expect(await usableLink(app, link.token, at)).toMatchObject({
      userId: other.userId,
      kind: 'recovery',
    });
    const [audit] = await db.sql<{ actor: string; reason: string; after: object }[]>`
      SELECT actor, reason, after FROM audit_log
      WHERE action = 'console.recovery_link.issue' AND entity = ${`founder:${other.userId}`}
    `;
    expect(audit).toMatchObject({
      actor: `founder:${owner.userId}`,
      reason: 'Lost both passkeys with a stolen laptop',
    });
    expect(JSON.stringify(audit)).not.toContain(link.token);

    const refused = (issuerId: string, targetUserId: string) =>
      issueRecoveryLink(app, { issuerId, targetUserId, reason: 'r', now: at });
    await expect(refused(owner.userId, owner.userId)).rejects.toBeInstanceOf(RecoveryTargetError);
    const [fan] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES ('fan3@example.test', 'fan3@example.test')
      RETURNING id
    `;
    await expect(refused(owner.userId, fan?.id ?? '')).rejects.toBeInstanceOf(RecoveryTargetError);
    // The database itself refuses a recovery link from someone who is not an owner.
    await expect(refused(fan?.id ?? '', other.userId)).rejects.toThrow(/only an owner/);
    await expect(
      app`INSERT INTO console_registration_links (token_hash, user_id, kind, created_by, expires_at)
          VALUES (${'e'.repeat(64)}, ${owner.userId}, 'recovery', ${`founder:${owner.userId}`},
                  now() + interval '1 day')`,
    ).rejects.toThrow(/check constraint/);
    await expect(
      app`INSERT INTO console_registration_links (token_hash, user_id, kind, created_by, expires_at)
          VALUES (${'f'.repeat(64)}, ${owner.userId}, 'invite', 'system:console-invite',
                  now() + interval '30 days')`,
    ).rejects.toThrow(/check constraint/);
    // Removing the issuing owner cancels the recovery links they issued.
    const third = await invite();
    const fromThird = await issueRecoveryLink(app, {
      issuerId: third.userId,
      targetUserId: other.userId,
      reason: 'r',
      now: at,
    });
    expect(await usableLink(app, fromThird.token, at)).not.toBeNull();
    await db.sql`UPDATE users SET deleted_at = now() WHERE id = ${third.userId}`;
    expect(await usableLink(app, fromThird.token, at)).toBeNull();
    expect(await useLink(app, hashSessionToken(fromThird.token), at)).toBe(false);
    // An invite does not depend on anyone staying an owner.
    expect(await usableLink(app, other.token, at)).not.toBeNull();
    // And the application can never add a founder.
    await expect(app`INSERT INTO founders (user_id) VALUES (${fan?.id ?? ''})`).rejects.toThrow(
      /permission denied/,
    );
  });

  it('lists live founders in the order they were added, with their passkeys counted', async () => {
    const first = await invite(new Date('2027-07-01T09:00:00Z'));
    const second = await invite(new Date('2027-07-02T09:00:00Z'));
    const at = new Date('2027-07-03T09:00:00Z');
    await insertPasskey(app, passkey(first.userId), at);
    await insertPasskey(app, passkey(first.userId), at);
    const revoked = passkey(second.userId);
    await insertPasskey(app, revoked, at);
    await db.sql`UPDATE passkey_credentials SET revoked_at = ${at} WHERE id = ${revoked.id}`;

    const listed = await listFounders(app);
    const mine = listed.filter((f) => [first.userId, second.userId].includes(f.userId));
    expect(mine.map((f) => ({ email: f.email, passkeys: f.passkeys }))).toEqual([
      { email: first.email, passkeys: 2 },
      { email: second.email, passkeys: 0 },
    ]);
    expect(listed.map((f) => f.addedAt.getTime())).toEqual(
      [...listed.map((f) => f.addedAt.getTime())].sort((a, b) => a - b),
    );
    // A deleted account is no longer listed.
    await db.sql`UPDATE users SET deleted_at = ${at} WHERE id = ${second.userId}`;
    expect((await listFounders(app)).some((f) => f.userId === second.userId)).toBe(false);
  });

  it('lets a founder switch the shortcuts off for themself, and changes nothing else', async () => {
    const one = await invite(new Date('2027-07-04T09:00:00Z'));
    const other = await invite(new Date('2027-07-04T09:00:00Z'));
    expect(await founderShortcuts(app, one.userId)).toBe(true);
    await setFounderShortcuts(app, one.userId, false);
    expect(await founderShortcuts(app, one.userId)).toBe(false);
    expect(await founderShortcuts(app, other.userId)).toBe(true);
    await setFounderShortcuts(app, one.userId, true);
    expect(await founderShortcuts(app, one.userId)).toBe(true);
    // Who is a founder, and since when, stays the owners' to say.
    for (const change of [
      app`UPDATE founders SET added_at = now() WHERE user_id = ${one.userId}`,
      app`UPDATE founders SET user_id = ${other.userId} WHERE user_id = ${one.userId}`,
      app`DELETE FROM founders WHERE user_id = ${one.userId}`,
    ]) {
      await expect(change).rejects.toThrow(/permission denied/);
    }
  });

  it('runs as `pnpm console:invite <email>` and prints the link', async () => {
    const run = promisify(execFile);
    const packageDir = join(dirname(fileURLToPath(import.meta.url)), '..');
    const { stdout } = await run(
      'pnpm',
      ['exec', 'tsx', 'src/cli/console-invite.ts', 'cli.owner@example.test'],
      {
        cwd: packageDir,
        env: {
          ...process.env,
          APP_ENV: 'test',
          DATABASE_URL: db.url,
          PUBLIC_ORIGIN: 'https://console.streamerpay.example',
        },
      },
    );
    const url =
      /https:\/\/console\.streamerpay\.example\/console\/register#([A-Za-z0-9_-]{43})/.exec(stdout);
    expect(stdout).toContain('Created the account cli.owner@example.test; it is now a founder.');
    expect(url).not.toBeNull();
    const link = await usableLink(app, url?.[1] ?? '', new Date());
    expect(link?.kind).toBe('invite');

    await expect(
      run('pnpm', ['exec', 'tsx', 'src/cli/console-invite.ts'], { cwd: packageDir }),
    ).rejects.toMatchObject({ code: 2 });
  }, 60_000);
});
