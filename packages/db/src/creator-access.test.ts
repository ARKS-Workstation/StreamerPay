import { generateKeyEntry, parseKeyring, type NoticeText } from '@sp/domain';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { AccountProblem } from './account-change';
import { closeAccount } from './closing';
import { changeSignIn, closeSecondAccount, signOutCreator } from './creator-access';
import { creatorByHandle } from './creators';
import type { TransactionalQueue } from './messages';
import { creatorNotices } from './notices';
import { createSessionStore } from './sessions';
import { ChannelTakenError, signInCreator, type PlatformSignIn } from './sign-in';
import { recipientState, saveEmailPreferences } from './suppressions';
import { agreeToTerms } from './terms';
import { books, seedPayee } from './test-books';
import { seedCreator, useMigratedDatabase } from './test-helpers';

const NOW = new Date('2027-03-03T09:00:00Z');
const key = (name: string) => parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, name);
const later = (hours: number) => new Date(NOW.getTime() + hours * 3_600_000);
const notice = (subject: string): NoticeText => ({ kind: 'sign_in', subject, body: `${subject}.` });

/** Somebody who cannot get at their account, or has two (Creator Terms 3.8, 4.8, 4.10). */
describe('who gets at an account', () => {
  const db = useMigratedDatabase();
  let app: postgres.Sql;
  let founderId = '';
  let n = 0;
  const queue: TransactionalQueue = { send: async () => 'job' };

  beforeAll(async () => {
    app = postgres(db.url, {
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    ({ userId: founderId } = await seedCreator(db.sql, 'ada'));
    await db.sql`INSERT INTO founders (user_id) VALUES (${founderId})`;
  });
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });
  beforeEach(() => {
    n += 1;
  });

  const person = (
    name: string,
    { provider = 'twitch', subject = name, email = `${name}@stream.test`, now = NOW } = {},
  ): PlatformSignIn => ({
    ...{ provider: provider as 'twitch' | 'google', subject, email, now },
    scopes: ['user:read:email'],
    channel:
      provider === 'twitch'
        ? { platform: 'twitch', platformChannelId: subject, displayName: name, name }
        : null,
    ...{ lead: null, inviterId: null, signupsOpen: true },
  });
  const signUp = async (who: PlatformSignIn) => {
    const made = await signInCreator(app, who);
    await agreeToTerms(app, {
      ...{ userId: made.userId, document: 'creator', version: '1.0', now: NOW },
    });
    return made;
  };
  const by = (creatorId: string, now = NOW) => ({
    ...{ creatorId, founderId, reason: 'They showed us their channel', requestId: 'req', now },
  });
  const sessions = createSessionStoreAt();
  function createSessionStoreAt() {
    return {
      open: (userId: string) =>
        createSessionStore(app, { clock: () => NOW }).signIn({ userId, method: 'twitch' }),
      read: (token: string) => createSessionStore(app, { clock: () => later(2) }).read(token),
    };
  }
  const sentTo = async (creatorId: string) =>
    (
      await db.sql<{ recipient: string }[]>`
        SELECT recipient FROM messages WHERE creator_id = ${creatorId} ORDER BY created_at, id
      `
    ).map(({ recipient }) => recipient);
  const logged = async (creatorId: string) =>
    (
      await db.sql`
        SELECT action, reason, after FROM audit_log
        WHERE entity = ${`creator:${creatorId}`} ORDER BY at, id
      `
    ).map((row) => ({ ...row }));
  const refused = (act: Promise<unknown>, code: AccountProblem) =>
    expect(act).rejects.toMatchObject({ name: 'AccountChangeError', code });

  it('signs them out on every device', async () => {
    const { creatorId, userId } = await signUp(person(`leaked${n}`));
    const tokens = [await sessions.open(userId), await sessions.open(userId)];
    expect(await signOutCreator(app, by(creatorId))).toBe(2);
    for (const { token } of tokens) expect(await sessions.read(token)).toBeNull();
    expect(await signOutCreator(app, by(creatorId, later(1)))).toBe(0);
    expect(await logged(creatorId)).toMatchObject([
      { action: 'creator.sign_out', after: { sessions: 2 } },
      { action: 'creator.sign_out', after: { sessions: 0 } },
    ]);
  });

  const change = (
    creatorId: string,
    email: string | null,
    { forget = false, now = later(1) }: { forget?: boolean; now?: Date } = {},
  ) =>
    changeSignIn(app, queue, {
      ...by(creatorId, now),
      ...{ email, forget },
      notice: ({ address, forgotten }) =>
        notice([address ? 'address' : '', forgotten ? 'accounts' : ''].join(' ').trim()),
    });
  const toldLast = async (creatorId: string) =>
    (await creatorNotices(app, creatorId, later(9)))[0]?.subject;

  it('gives an account another address: whoever signs in with that one gets in', async () => {
    const lost = person(`lost${n}`);
    const { creatorId, userId, code } = await signUp(lost);
    await saveEmailPreferences(app, lost.email, { nudges: false }, NOW);
    const { token } = await sessions.open(userId);
    const address = `New.${n}@Stream.test`;
    await change(creatorId, address, { forget: true });

    expect(await sessions.read(token)).toBeNull();
    // The old address hears of it, and the dashboard says it.
    expect(await sentTo(creatorId)).toEqual([lost.email]);
    expect(await creatorNotices(app, creatorId, later(1))).toMatchObject([
      { kind: 'sign_in', subject: 'address accounts' },
    ]);
    // What they had turned off stays off.
    const { preferences } = await recipientState(app, address, later(1));
    expect(preferences).toMatchObject({ nudges: false, recaps: null });

    const google = person('x', { provider: 'google', subject: `g${n}`, email: address });
    expect(await signInCreator(app, google)).toMatchObject({ creatorId, code, newCreator: false });
    // The Twitch account that is lost opens nothing of theirs any more, and cannot take the channel.
    await expect(signInCreator(app, lost)).rejects.toBeInstanceOf(ChannelTakenError);
    const all = await logged(creatorId);
    // The next one that gets in is written down as well, though no other is left beside it.
    expect(all.map(({ action }) => action as string).sort()).toEqual([
      ...['creator.sign_in_add', 'creator.sign_in_change'],
    ]);
    const log = all.find(({ action }) => action === 'creator.sign_in_change');
    expect(log).toMatchObject({
      reason: 'They showed us their channel',
      after: { address: 'changed', signInsRemoved: 1, sessions: 1 },
    });
    expect(JSON.stringify(log)).not.toMatch(/@/);
  });

  it('writes to the new address no more than to one that had called our emails spam', async () => {
    const who = person(`spam${n}`);
    const { creatorId } = await signUp(who);
    await db.sql`
      INSERT INTO suppressions (email_normalized, reason, source)
      VALUES (${who.email}, 'complaint', 'test')
    `;
    await change(creatorId, `spam-new${n}@stream.test`);
    expect(await recipientState(app, `spam-new${n}@stream.test`, later(1))).toMatchObject({
      suppression: null,
      preferences: { nudges: false, recaps: false },
    });
  });

  it('keeps the platform accounts when only the address is lost, and the other way round', async () => {
    const who = person(`half${n}`);
    const { creatorId } = await signUp(who);
    await change(creatorId, `half-new${n}@stream.test`);
    expect(await toldLast(creatorId)).toBe('address');
    expect(await signInCreator(app, { ...who, now: later(2) })).toMatchObject({ creatorId });
    await refused(change(creatorId, `half-new${n}@stream.test`), 'no_change');
    await refused(change(creatorId, null), 'no_change');
    await change(creatorId, null, { forget: true, now: later(3) });
    expect(await toldLast(creatorId)).toBe('accounts');
    // They are gone already.
    await refused(change(creatorId, null, { forget: true, now: later(4) }), 'no_change');
    const [left] = await db.sql`
      SELECT count(*)::int AS left FROM oauth_identities i JOIN creators c ON c.user_id = i.user_id
      WHERE c.id = ${creatorId}
    `;
    expect(left).toEqual({ left: 0 });
  });

  it('leaves everything as it was when another account has the address', async () => {
    const { creatorId, userId } = await signUp(person(`first${n}`));
    await signUp(person(`second${n}`));
    const { token } = await sessions.open(userId);
    await refused(change(creatorId, `second${n}+x@stream.test`, { forget: true }), 'address_taken');
    expect(await sessions.read(token)).not.toBeNull();
    expect(await sentTo(creatorId)).toEqual([]);
    expect(await logged(creatorId)).toEqual([]);
    await closeAccount(app, { userId, scope: 'account', now: NOW });
    await refused(change(creatorId, `x${n}@stream.test`), 'closed');
  });

  describe('somebody with two accounts (4.10)', () => {
    const join = (creatorId: string, secondId: string) =>
      closeSecondAccount(app, queue, {
        ...by(creatorId, later(1)),
        secondId,
        notices: ({ stays, closes }) => ({
          stays: notice(`${stays} goes on without ${closes}`),
          closes: notice(`${closes} is closed`),
        }),
      });

    it('goes on with one, which both sign-ins open from then on', async () => {
      const main = person(`main${n}`);
      const spare = person(`spare${n}`);
      const [first, second] = [await signUp(main), await signUp(spare)];
      await join(first.creatorId, second.creatorId);

      const [closed] = await db.sql`
        SELECT c.status, x.cause FROM creators c JOIN creator_closures x ON x.creator_id = c.id
        WHERE c.id = ${second.creatorId}
      `;
      expect(closed).toEqual({ status: 'closed', cause: 'asked' });
      const page = async (creatorId: string) =>
        (await db.sql<{ handle: string }[]>`SELECT handle FROM creators WHERE id = ${creatorId}`)[0]
          ?.handle;
      const pages = [await page(first.creatorId), await page(second.creatorId)];
      expect(await toldLast(first.creatorId)).toBe(pages.join(' goes on without '));
      expect(await toldLast(second.creatorId)).toBe(`${pages[1]} is closed`);
      expect(await creatorByHandle(app, pages[1] ?? '')).toBe(second.creatorId);
      expect(await creatorByHandle(app, `nobody${n}`)).toBeNull();
      expect(await sentTo(first.creatorId)).toEqual([main.email]);
      expect(await sentTo(second.creatorId)).toEqual([spare.email]);
      for (const who of [main, spare]) {
        expect(await signInCreator(app, { ...who, now: later(2) })).toMatchObject({
          creatorId: first.creatorId,
          ...{ newCreator: false, reopened: false },
        });
      }
      // The channel of the second is one of the first's now, proved by that sign-in.
      const channels = await db.sql<{ id: string }[]>`
        SELECT platform_channel_id AS id FROM channels WHERE creator_id = ${first.creatorId}
        ORDER BY 1
      `;
      expect(channels.map(({ id }) => id)).toEqual([`main${n}`, `spare${n}`]);
      expect(await logged(first.creatorId)).toMatchObject([
        { action: 'creator.second_account_close', after: { closed: second.creatorId } },
      ]);
    });

    it('stays open while it has money that nobody could give a bank account for any more', async () => {
      const [first, second] = [await signUp(person(`rich${n}`)), await signUp(person(`poor${n}`))];
      const { creatorId, userId, code } = second;
      const [sale] = await books(() => db.sql, NOW).enoughSales({
        ...{ creatorId, userId, code: code ?? '' },
      });
      expect(sale?.commission).toBeTruthy();
      await refused(join(first.creatorId, creatorId), 'no_details');
      expect(await logged(first.creatorId)).toEqual([]);

      const keys = { sealing: key('SEALING_KEYS'), accounts: key('ACCOUNT_HASH_KEYS') };
      const profile = await seedPayee(db.sql, keys, creatorId);
      await db.sql`UPDATE payout_profiles SET needs_update_at = ${NOW} WHERE id = ${profile}`;
      await refused(join(first.creatorId, creatorId), 'no_details');
      await seedPayee(db.sql, keys, creatorId);
      await join(first.creatorId, creatorId);
      expect(await toldLast(creatorId)).toMatch(/ is closed$/);
    });

    it('is two accounts that are open, not one twice', async () => {
      const [first, second] = [await signUp(person(`a${n}`)), await signUp(person(`b${n}`))];
      await refused(join(first.creatorId, first.creatorId), 'no_change');
      await closeAccount(app, { userId: second.userId, scope: 'account', now: NOW });
      await refused(join(first.creatorId, second.creatorId), 'closed');
      await refused(join(first.creatorId, '00000000-0000-7000-8000-000000000000'), 'not_found');
      expect(await logged(first.creatorId)).toEqual([]);
    });
  });
});
