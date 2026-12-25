import { randomUUID } from 'node:crypto';

import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { closeAccount } from './closing';
import { creatorNotes, addCreatorNote, deleteCreatorNote } from './creator-notes';
import { creatorCounts, findCreators, getCreator, listCreators } from './creators';
import { placeHold, releaseHold } from './holds';
import {
  recordReferralVoid,
  seedCreator,
  seedPaidOrder,
  useMigratedDatabase,
} from './test-helpers';

const NOW = new Date('2027-03-03T09:00:00Z');
const day = (days: number) => new Date(NOW.getTime() + days * 86_400_000);

/** Streamers as the console shows them, read as the app's role (plan 14.2 Creators). */
describe('streamers in the console', () => {
  const db = useMigratedDatabase();
  let app: postgres.Sql;
  /** By handle. */
  const ids: Record<string, string> = {};
  const id = (handle: string) => ids[handle] ?? '';
  let founderId = '';

  /** A streamer who joined `days` after `NOW`, with a code and a Twitch channel. */
  const join = async (handle: string, days: number, more: { channel?: string | null } = {}) => {
    const { creatorId } = await seedCreator(db.sql, handle);
    ids[handle] = creatorId;
    await db.sql`UPDATE creators SET created_at = ${day(days)} WHERE id = ${creatorId}`;
    await db.sql`
      INSERT INTO creator_codes (code, creator_id, is_primary, created_at)
      VALUES (${handle}, ${creatorId}, true, ${day(days)})
    `;
    const { channel = `${handle} live` } = more;
    if (channel === null) return;
    await db.sql`
      INSERT INTO channels (creator_id, platform, platform_channel_id, display_name, login,
                            verified_via, verified_at)
      VALUES (${creatorId}, 'twitch', ${`tw_${handle}`}, ${channel}, ${`login_${handle}`}, 'oauth',
              ${day(days)})
    `;
  };

  beforeAll(async () => {
    app = postgres(db.url, {
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    await join('maya', 0, { channel: 'Maya plays 100%' });
    await join('alex', 1);
    await join('sam_s', 2);
    await join('unfinished', 3, { channel: null });
    await join('gone', 4);
    await db.sql`DELETE FROM creator_codes WHERE creator_id = ${id('unfinished')}`.catch(() => 0);
    await db.sql`UPDATE creators SET tier = 'full' WHERE id IN (${id('maya')}, ${id('sam_s')})`;
    await db.sql`UPDATE creators SET status = 'suspended' WHERE id = ${id('sam_s')}`;
    const unfinished = db.sql`SELECT user_id FROM creators WHERE id = ${id('unfinished')}`;
    await db.sql`ALTER TABLE terms_acceptances DISABLE TRIGGER USER`;
    await db.sql`DELETE FROM terms_acceptances WHERE user_id = (${unfinished})`;
    await db.sql`ALTER TABLE terms_acceptances ENABLE TRIGGER USER`;
    const [gone] = await db.sql<{ userId: string }[]>`
      SELECT user_id AS "userId" FROM creators WHERE id = ${id('gone')}
    `;
    await closeAccount(app, { userId: gone?.userId ?? '', scope: 'account', now: day(5) });
    const { userId } = await seedCreator(db.sql, 'ada');
    founderId = userId;
    await db.sql`INSERT INTO founders (user_id) VALUES (${userId})`;
    await db.sql`UPDATE creators SET created_at = ${day(-9)} WHERE user_id = ${userId}`;
  });
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });

  const handles = (rows: { handle: string }[]) => rows.map(({ handle }) => handle);
  const list = (more: Partial<Parameters<typeof listCreators>[1]> = {}) =>
    listCreators(app, { standing: null, tier: null, limit: 50, ...more });

  it('lists them by when they joined, a page at a time, without the closed ones', async () => {
    const all = await list();
    expect(handles(all)).toEqual(['unfinished', 'sam_s', 'alex', 'maya', 'ada']);
    expect(all.at(3)).toEqual({
      ...{ id: id('maya'), handle: 'maya', name: 'Maya plays 100%', tier: 'full' },
      ...{ standing: 'open', code: 'MAYA', platforms: ['twitch'], openCases: 0, joinedAt: NOW },
    });
    const first = await list({ limit: 2 });
    expect(handles(await list({ limit: 2, before: first.at(-1)?.id ?? null }))).toEqual([
      'alex',
      'maya',
    ]);
    expect(handles(await list({ before: 'not an ID' }))).toHaveLength(5);
  });

  it('keeps those that stand somewhere, or are of a tier, and counts them', async () => {
    expect(handles(await list({ standing: 'open' }))).toEqual(['alex', 'maya', 'ada']);
    expect(handles(await list({ standing: 'joining' }))).toEqual(['unfinished']);
    expect(handles(await list({ standing: 'suspended' }))).toEqual(['sam_s']);
    expect(handles(await list({ standing: 'closed' }))).toEqual(['gone']);
    expect(handles(await list({ tier: 'full' }))).toEqual(['sam_s', 'maya']);
    expect(handles(await list({ tier: 'full', standing: 'open' }))).toEqual(['maya']);
    const counts = await creatorCounts(app);
    expect(
      counts.map(({ standing, tier, count }) => `${standing} ${tier} ${count}`).toSorted(),
    ).toEqual([
      'closed limited 1',
      'joining limited 1',
      'open full 1',
      'open limited 2',
      'suspended full 1',
    ]);
  });

  it.each([
    ['a page name', 'alex', ['alex']],
    ['a page name as we write it', '@Alex', ['alex']],
    ['a code in any case', 'mAyA', ['maya']],
    ['part of a channel\u2019s name', 'plays 100%', ['maya']],
    ['a Twitch name', 'login_sam', ['sam_s']],
    ['a channel\u2019s ID', 'tw_maya', ['maya']],
    ['an address', 'Alex+tag@example.com', ['alex']],
    ['part of an address', 'sam_s@', ['sam_s']],
    ['a page name of a closed account', 'gone', ['gone']],
    ['nothing', '   ', []],
    ['a sign that stands for anything in SQL', '%', ['maya']],
    ['nobody', 'zzz', []],
  ])('finds them by %s', async (_what, typed, found) => {
    expect(handles(await findCreators(app, typed, 10))).toEqual(found);
  });

  it('finds whoever it names exactly before anybody else, and by an ID', async () => {
    await join('alexandra', 6);
    expect(handles(await findCreators(app, 'alex', 10))).toEqual(['alex', 'alexandra']);
    expect(handles(await findCreators(app, 'alex', 1))).toEqual(['alex']);
    expect(handles(await findCreators(app, id('sam_s'), 10))).toEqual(['sam_s']);
    // A code that they had before finds them as well.
    await db.sql`
      INSERT INTO creator_codes (code, creator_id) VALUES ('OLDCODE', ${id('alex')})
    `;
    expect(handles(await findCreators(app, 'oldcode', 10))).toEqual(['alex']);
  });

  it('shows one with all that belongs to them', async () => {
    const [sam, alex] = [id('sam_s'), id('alex')];
    await db.sql`
      INSERT INTO oauth_identities (user_id, provider, provider_subject, updated_at)
      SELECT user_id, 'twitch', 'tw_alex', ${day(2)} FROM creators WHERE id = ${alex}
    `;
    await db.sql`
      UPDATE creators SET activated_at = ${day(3)}, invite_unlocked_at = ${day(2)},
                          paused_until = ${day(20)}
      WHERE id = ${alex}
    `;
    await app.begin(async (tx) => {
      const by = { actor: 'system:test', now: day(4) };
      await placeHold(tx, { creatorId: alex }, { ...by, reason: 'bank_change' });
      await placeHold(tx, { creatorId: alex }, { ...by, reason: 'dispute_rate', now: day(5) });
      await placeHold(tx, { creatorId: alex }, { ...by, reason: 'suspension' });
      await releaseHold(tx, { creatorId: alex }, { ...by, reason: 'suspension', now: day(6) });
    });
    const shown = await getCreator(app, alex, day(7));
    expect(shown).toMatchObject({
      ...{ id: alex, handle: 'alex', name: 'alex live', email: 'alex@example.com' },
      ...{ activatedAt: day(3), inviteUnlockedAt: day(2), firstPayoutAt: null },
      ...{ pausedUntil: day(20), agreed: { version: '1.0' }, closure: null },
      signIns: [{ provider: 'twitch', lastAt: day(2) }],
      channels: [
        {
          ...{ platform: 'twitch', platformChannelId: 'tw_alex', login: 'login_alex' },
          ...{ displayName: 'alex live', verifiedVia: 'oauth', verifiedAt: day(1) },
        },
      ],
      ...{ referral: null, invited: { joined: 0, active: 0 } },
      holds: [
        { reason: 'dispute_rate', since: day(5) },
        { reason: 'bank_change', since: day(4) },
      ],
    });
    expect(shown?.codes.map(({ code, primary }) => [code, primary])).toEqual([
      ['ALEX', true],
      ['OLDCODE', false],
    ]);
    // A pause that is over is none.
    expect((await getCreator(app, alex, day(21)))?.pausedUntil).toBeNull();
    expect((await getCreator(app, sam, NOW))?.standing).toBe('suspended');
    expect(await getCreator(app, id('gone'), NOW)).toMatchObject({
      ...{ standing: 'closed', email: null, channels: [], signIns: [] },
      closure: { at: day(5), cause: 'asked', mayReturn: false },
    });
    expect(await getCreator(app, randomUUID(), NOW)).toBeNull();
    expect(await getCreator(app, 'not an ID', NOW)).toBeNull();
  });

  it('says of each code whether it has sold, and so stays theirs (6.9)', async () => {
    const sold = async (name: string, attribution: 'credited' | 'self_purchase' | null) => {
      const { creatorId } = await seedPaidOrder(db.sql, name, { attribution });
      return (await getCreator(app, creatorId, NOW))?.codes.map((one) => one.sold);
    };
    expect(await sold('sold', 'credited')).toEqual([true]);
    // Paid, and not looked at yet: it counts until we know better.
    expect(await sold('fresh', null)).toEqual([true]);
    expect(await sold('own', 'self_purchase')).toEqual([false]);
  });

  it('shows who invited them, and whether it counts', async () => {
    const { creatorId: inviter, userId } = await seedCreator(db.sql, 'inviter');
    const invite = (handle: string) =>
      db.sql.begin(async (tx) => {
        const made = await seedCreator(tx, handle);
        await tx`
          INSERT INTO referrals (referred_creator_id, referrer_creator_id, captured_via)
          VALUES (${made.creatorId}, ${inviter}, 'invite_link')
        `;
        return made;
      });
    const invited = await invite('invited');
    const referral = async (creatorId = invited.creatorId) =>
      (await getCreator(app, creatorId, NOW))?.referral;
    expect(await referral()).toMatchObject({
      by: { id: inviter, handle: 'inviter', name: 'inviter' },
      ...{ corrected: false, voided: false, ended: false, counts: true },
    });
    const theirs = async () => (await getCreator(app, inviter, NOW))?.invited;
    expect(await theirs()).toEqual({ joined: 1, active: 0 });
    await db.sql`UPDATE creators SET activated_at = ${NOW} WHERE id = ${invited.creatorId}`;
    expect(await theirs()).toEqual({ joined: 1, active: 1 });
    await recordReferralVoid(db.sql, invited.creatorId);
    expect(await referral()).toMatchObject({ voided: true, ended: false, counts: false });
    expect(await theirs()).toEqual({ joined: 0, active: 0 });
    const { creatorId: second } = await invite('invited_2');
    expect(await referral(second)).toMatchObject({ ended: false, counts: true });
    await closeAccount(app, { userId, scope: 'account', now: NOW });
    expect(await referral(second)).toMatchObject({ voided: false, ended: true, counts: false });
  });

  describe('what founders note about them', () => {
    const by = (now = NOW) => ({ creatorId: id('maya'), founderId, now });

    it('is kept for founders, and the log never says what it was', async () => {
      const body = 'Wants to hear from us by phone.\nNot on Mondays.';
      const first = await addCreatorNote(app, { ...by(), body });
      await addCreatorNote(app, { ...by(day(1)), body: 'Another.' });
      expect(await creatorNotes(app, id('maya'))).toMatchObject([
        { body: 'Another.', writtenBy: 'ada@example.com', writtenAt: day(1) },
        { id: first, body },
      ]);
      await deleteCreatorNote(app, { ...by(day(2)), noteId: first });
      await deleteCreatorNote(app, { ...by(day(2)), noteId: first });
      // Somebody else's note is not theirs to delete here.
      const [left] = await creatorNotes(app, id('maya'));
      await deleteCreatorNote(app, {
        ...{ ...by(day(2)), creatorId: id('alex'), noteId: left?.id ?? '' },
      });
      expect(await creatorNotes(app, id('maya'))).toHaveLength(1);
      const log = await db.sql`
        SELECT action, before, after FROM audit_log
        WHERE action LIKE 'creator.note%' ORDER BY at, id
      `;
      expect(log.map(({ action }) => action)).toEqual([
        'creator.note_add',
        'creator.note_add',
        'creator.note_delete',
      ]);
      expect(JSON.stringify(log)).not.toMatch(/phone|Another/);
    });

    it('goes with the account, and none is written about a closed one', async () => {
      const { creatorId, userId } = await seedCreator(db.sql, 'noted');
      await addCreatorNote(app, { ...by(), creatorId, body: 'A note.' });
      await closeAccount(app, { userId, scope: 'account', now: NOW });
      expect(await creatorNotes(app, creatorId)).toEqual([]);
      await expect(
        addCreatorNote(app, { ...by(), creatorId, body: 'Too late.' }),
      ).rejects.toMatchObject({ code: 'closed' });
    });
  });
});
