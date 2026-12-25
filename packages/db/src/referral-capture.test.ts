import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { issueCreatorCode } from './codes';
import { invitedBy, invitedStreamers, inviterWith, referralCounts } from './referrals';
import { signInCreator, SignupsClosedError, type PlatformSignIn } from './sign-in';
import { agreeToTerms } from './terms';
import {
  atOnce,
  moveCodeAway,
  recordReferralVoid,
  seedCreator,
  someoneWaits,
  useMigratedDatabase,
} from './test-helpers';

/** Invite links and referrals (plan 12.1, 12.2) on a real database, as the app role. */
describe('inviting a streamer', () => {
  const db = useMigratedDatabase();
  let app: postgres.Sql;
  const NOW = new Date('2027-02-10T12:00:00Z');
  let n = 0;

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

  /** Somebody with a Twitch channel called Inviter<n>, its code, and an invite link that works. */
  async function inviter({ unlocked = true } = {}) {
    n += 1;
    const name = `inviter${n}`;
    const { userId, creatorId } = await seedCreator(db.sql, name);
    await db.sql`
      INSERT INTO channels (creator_id, platform, platform_channel_id, display_name, login,
                            verified_via)
      VALUES (${creatorId}, 'twitch', ${`8${n}`}, ${`Inviter${n}`}, ${name}, 'oauth')
    `;
    const channel = { channelName: name, platform: 'twitch' } as const;
    const { code } = await issueCreatorCode(db.sql, { creatorId, ...channel, now: NOW });
    if (unlocked) await set(creatorId, { invite_unlocked_at: NOW });
    return { userId, creatorId, code, name: `Inviter${n}` };
  }

  const set = (creatorId: string, columns: { invite_unlocked_at?: Date | null; status?: string }) =>
    app`UPDATE creators SET ${app(columns)} WHERE id = ${creatorId}`;

  /** The code they get at their next sign-in, once theirs was given away. */
  const signInAgain = (creatorId: string) =>
    issueCreatorCode(app, {
      creatorId,
      channelName: `again${(n += 1)}`,
      platform: 'twitch',
      now: NOW,
    });

  /** A Twitch sign-in no other test uses, by default of somebody new. */
  function signIn(over: Partial<PlatformSignIn> = {}): PlatformSignIn {
    n += 1;
    const subject = String(90_000 + n);
    const name = `newcomer${n}`;
    return {
      provider: 'twitch',
      subject,
      email: `${name}@example.test`,
      scopes: ['user:read:email'],
      channel: { platform: 'twitch', platformChannelId: subject, displayName: name, name },
      lead: null,
      inviterId: null,
      signupsOpen: true,
      now: NOW,
      ...over,
    };
  }

  /** Who the database says invited them, and how. */
  const referralOf = async (creatorId: string) => {
    const [row] = await app`
      SELECT referrer_creator_id AS by, captured_via AS via, corrected_at AS corrected
      FROM referrals WHERE referred_creator_id = ${creatorId}
    `;
    return row ? { ...row } : null;
  };
  const invitedThrough = (creatorId: string) => ({
    by: creatorId,
    via: 'invite_link',
    corrected: null,
  });

  const agree = (userId: string) =>
    agreeToTerms(app, { userId, document: 'creator', version: '1.0', now: NOW });

  describe('an invite link', () => {
    it('is that of who has the code, however it is written, and says their channel’s name', async () => {
      const maya = await inviter();
      const found = { creatorId: maya.creatorId, name: maya.name };
      expect(await inviterWith(app, maya.code)).toEqual(found);
      expect(await inviterWith(app, maya.code.toLowerCase())).toEqual(found);
      // An older code of theirs works for ever (6.2).
      await db.sql`
        INSERT INTO creator_codes (creator_id, code, is_primary)
        VALUES (${maya.creatorId}, ${`OLD_${maya.code}`}, false)
      `;
      expect(await inviterWith(app, `old_${maya.code}`)).toEqual(found);
    });

    it('goes with the code when a founder gives it to somebody else (P13)', async () => {
      const maya = await inviter();
      await moveCodeAway(db.sql, maya.code);
      // Whoever has it now cannot invite yet.
      expect(await inviterWith(app, maya.code)).toBeNull();
      const { code } = await signInAgain(maya.creatorId);
      expect((await inviterWith(app, code))?.creatorId).toBe(maya.creatorId);
    });

    // A pause stops tips, recaps and playtest invitations, and nothing else (Creator Terms 26.4,
    // 26.5), and an unlocked link stays unlocked (36.4).
    it.each([
      ['active', true],
      ['paused', true],
      ['suspended', false],
      ['closed', false],
    ] as const)('works while its owner is %s: %s', async (status, works) => {
      const maya = await inviter();
      await set(maya.creatorId, { status });
      expect((await inviterWith(app, maya.code))?.creatorId ?? null).toBe(
        works ? maya.creatorId : null,
      );
      // The same for somebody who opened it before, and comes back from the platform now.
      const made = await signInCreator(app, signIn({ inviterId: maya.creatorId }));
      expect(made).toMatchObject({ newCreator: true, referred: works });
      expect(made.code).not.toBeNull();
      expect(await referralOf(made.creatorId)).toEqual(
        works ? invitedThrough(maya.creatorId) : null,
      );
    });

    it('is nobody’s while it is locked, or its owner has not agreed to the terms', async () => {
      expect(await inviterWith(app, 'NOBODY_HAS_IT')).toBeNull();
      const locked = await inviter({ unlocked: false });
      expect(await inviterWith(app, locked.code)).toBeNull();
      const name = `unsigned${(n += 1)}`;
      const channel = {
        platform: 'twitch',
        platformChannelId: name,
        displayName: name,
        name,
      } as const;
      const unsigned = await signInCreator(app, signIn({ channel }));
      await set(unsigned.creatorId, { invite_unlocked_at: NOW });
      expect(await inviterWith(app, unsigned.code ?? '')).toBeNull();
    });
  });

  describe('somebody who comes through it', () => {
    it('is recorded with their account, once and for good', async () => {
      const [maya, alex] = [await inviter(), await inviter()];
      const newcomer = signIn({ inviterId: maya.creatorId });
      const made = await signInCreator(app, newcomer);
      expect(made).toMatchObject({ newCreator: true, referred: true });
      expect(await referralOf(made.creatorId)).toEqual(invitedThrough(maya.creatorId));
      expect(await invitedBy(app, made.creatorId)).toBe(maya.name);
      // The next sign-ins change nothing, through whoever's link they come.
      for (const inviterId of [null, maya.creatorId, alex.creatorId]) {
        const again = await signInCreator(app, { ...newcomer, inviterId });
        expect(again).toMatchObject({ newCreator: false, referred: false });
      }
      expect(await referralOf(made.creatorId)).toEqual(invitedThrough(maya.creatorId));
    });

    it('is recorded from Google too, before any channel is proved', async () => {
      const maya = await inviter();
      const tuber = signIn({ provider: 'google', channel: null, inviterId: maya.creatorId });
      const made = await signInCreator(app, tuber);
      expect(made).toMatchObject({ code: null, referred: true });
      expect(await referralOf(made.creatorId)).toEqual(invitedThrough(maya.creatorId));
    });

    it('T17 can be a lead, from an email’s button or known by the address alone', async () => {
      const maya = await inviter();
      const leadWith = async (email: string) => {
        const [lead] = await db.sql<{ id: string }[]>`
          INSERT INTO leads (email, email_normalized, import_batch_id, mx_ok, status)
          VALUES (${email}, ${email}, gen_random_uuid(), true, 'in_sequence') RETURNING id
        `;
        const [message] = await db.sql<{ id: string }[]>`
          INSERT INTO messages (recipient, lead_id, kind, sequence_step, template_id,
                                idempotency_key, sent_at)
          VALUES (${email}, ${lead?.id ?? ''}, 'sequence', 1, 'lead.e1', ${`sequence:${lead?.id ?? ''}:1`}, now())
          RETURNING id
        `;
        return { leadId: lead?.id ?? '', messageId: message?.id ?? '' };
      };
      const known = signIn({ inviterId: maya.creatorId });
      const byAddress = await leadWith(known.email);
      const fromButton = await leadWith('another.address@example.test');
      for (const [person, lead] of [
        [known, byAddress],
        [signIn({ inviterId: maya.creatorId, lead: fromButton }), fromButton],
      ] as const) {
        const made = await signInCreator(app, person);
        expect(made.referred).toBe(true);
        expect(await referralOf(made.creatorId)).toEqual(invitedThrough(maya.creatorId));
        const [now] = await app`SELECT status, creator_id FROM leads WHERE id = ${lead.leadId}`;
        expect(now).toEqual({ status: 'signed_up', creator_id: made.creatorId });
      }
    });

    it('can have bought from us before: a buyer is not a streamer yet', async () => {
      const maya = await inviter();
      const buyer = signIn({ inviterId: maya.creatorId });
      const [user] = await db.sql<{ id: string }[]>`
        INSERT INTO users (email, email_normalized) VALUES (${buyer.email}, ${buyer.email})
        RETURNING id
      `;
      const made = await signInCreator(app, buyer);
      expect(made).toMatchObject({ userId: user?.id, newCreator: true, referred: true });
    });

    it('is recorded once when the platform sends them back twice at the same moment', async () => {
      const maya = await inviter();
      const newcomer = signIn({ inviterId: maya.creatorId });
      const [user] = await db.sql<{ id: string }[]>`
        INSERT INTO users (email, email_normalized) VALUES (${newcomer.email}, ${newcomer.email})
        RETURNING id
      `;
      const hold = (tx: postgres.TransactionSql) =>
        tx`SELECT 1 FROM users WHERE id = ${user?.id ?? ''} FOR UPDATE`;
      const arrive = () => signInCreator(app, newcomer);
      const both = await atOnce(db.sql, hold, [arrive, arrive]);
      expect(both.map(({ referred }) => referred).sort()).toEqual([false, true]);
      expect(both[0]?.creatorId).toBe(both[1]?.creatorId);
      expect(await referralOf(both[0]?.creatorId ?? '')).toEqual(invitedThrough(maya.creatorId));
    });
  });

  describe('nothing is recorded, and the sign-in goes on', () => {
    it('for a streamer who has an account, however far they got with it', async () => {
      const maya = await inviter();
      const early = signIn();
      const { creatorId, userId } = await signInCreator(app, early);
      // They have not agreed to the terms yet, and then they have.
      expect((await signInCreator(app, { ...early, inviterId: maya.creatorId })).referred).toBe(
        false,
      );
      await agree(userId);
      // With the other platform for the first time, on the same address.
      const other = signIn({
        provider: 'google',
        email: early.email,
        channel: null,
        inviterId: maya.creatorId,
      });
      expect(await signInCreator(app, other)).toMatchObject({
        creatorId,
        newCreator: false,
        newIdentity: true,
        referred: false,
      });
      expect(await referralOf(creatorId)).toBeNull();
      expect(await invitedBy(app, creatorId)).toBeNull();
    });

    it('for the inviter themself, whichever of their accounts they open their link with', async () => {
      const own = signIn();
      const { creatorId, userId } = await signInCreator(app, own);
      await agree(userId);
      await set(creatorId, { invite_unlocked_at: NOW });
      const google = signIn({ provider: 'google', email: own.email, channel: null });
      for (const person of [own, google]) {
        const back = await signInCreator(app, { ...person, inviterId: creatorId });
        expect(back).toMatchObject({ creatorId, referred: false });
      }
      expect(await referralOf(creatorId)).toBeNull();
    });

    it('for an inviter whose link is locked, whatever the state said', async () => {
      const maya = await inviter({ unlocked: false });
      const made = await signInCreator(app, signIn({ inviterId: maya.creatorId }));
      expect(made).toMatchObject({ newCreator: true, referred: false });
      expect(await referralOf(made.creatorId)).toBeNull();
    });

    it('and nothing of them is kept while sign-ups are closed', async () => {
      const maya = await inviter();
      const newcomer = signIn({ inviterId: maya.creatorId, signupsOpen: false });
      await expect(signInCreator(app, newcomer)).rejects.toThrow(SignupsClosedError);
      expect(
        await app`SELECT 1 FROM referrals WHERE referrer_creator_id = ${maya.creatorId}`,
      ).toEqual([]);
    });
  });

  it('waits for an inviter who signs in at that moment, and records them after', async () => {
    const maya = await inviter();
    let made: ReturnType<typeof signInCreator> | undefined;
    await db.sql.begin(async (tx) => {
      await tx`SELECT 1 FROM creators WHERE id = ${maya.creatorId} FOR UPDATE`;
      made = signInCreator(app, signIn({ inviterId: maya.creatorId }));
      await someoneWaits(db.sql);
    });
    expect((await made)?.referred).toBe(true);
  });

  describe('a referral counts (Creator Terms 1.7, 36.6)', () => {
    const counting = (creatorId: string) => app<{ id: string }[]>`
      SELECT referred_creator_id AS id FROM referrals
      WHERE referrer_creator_id = ${creatorId} AND ${referralCounts(app)}
    `;

    it('once the streamer they invited has pressed “I agree”, and not before', async () => {
      const maya = await inviter();
      const [first, second] = [
        await signInCreator(app, signIn({ inviterId: maya.creatorId })),
        await signInCreator(app, signIn({ inviterId: maya.creatorId })),
      ];
      expect(await counting(maya.creatorId)).toEqual([]);
      await agree(first.userId);
      expect(await counting(maya.creatorId)).toEqual([{ id: first.creatorId }]);
      await agree(second.userId);
      expect(await counting(maya.creatorId)).toHaveLength(2);
    });

    it('and the inviter hears how many there are, and how many of them went live', async () => {
      const [maya, alex] = [await inviter(), await inviter()];
      const told = () => invitedStreamers(app, maya.creatorId);
      expect(await told()).toEqual({ signedUp: 0, active: 0 });
      const joined = [];
      for (const by of [maya, maya, maya, alex]) {
        joined.push(await signInCreator(app, signIn({ inviterId: by.creatorId })));
      }
      const [first, second, stopped, other] = joined;
      if (!first || !second || !stopped || !other) throw new Error('nobody joined');
      // One of them stopped at the terms.
      for (const { userId } of [first, second, other]) await agree(userId);
      expect(await told()).toEqual({ signedUp: 2, active: 0 });
      for (const { creatorId } of [second, other]) {
        await db.sql`UPDATE creators SET activated_at = ${NOW} WHERE id = ${creatorId}`;
      }
      expect(await told()).toEqual({ signedUp: 2, active: 1 });
      // Nobody hears of one that a founder found to be the same person.
      await recordReferralVoid(db.sql, second.creatorId);
      expect(await told()).toEqual({ signedUp: 1, active: 0 });
    });

    it('only for an inviter who has agreed too: a founder’s correction can name one who has not', async () => {
      const founder = await inviter();
      await db.sql`INSERT INTO founders (user_id) VALUES (${founder.userId})`;
      // They stopped at the terms.
      const early = await signInCreator(app, signIn());
      const late = await signInCreator(app, signIn());
      await agree(late.userId);
      await app`
        SELECT correct_referral(${late.creatorId}, ${early.creatorId}, 'said so by email',
                                ${founder.userId})
      `;
      expect(await counting(early.creatorId)).toEqual([]);
      await agree(early.userId);
      expect(await counting(early.creatorId)).toEqual([{ id: late.creatorId }]);
    });

    it('and no longer once a founder has found that the two are one person', async () => {
      const maya = await inviter();
      const second = await signInCreator(app, signIn({ inviterId: maya.creatorId }));
      await agree(second.userId);
      expect(await counting(maya.creatorId)).toHaveLength(1);
      await recordReferralVoid(db.sql, second.creatorId);
      expect(await counting(maya.creatorId)).toEqual([]);
    });
  });

  it('names an inviter without a readable channel name by their handle, and one who left not at all', async () => {
    const { creatorId: inviterId } = await seedCreator(db.sql, 'handle_only');
    await set(inviterId, { invite_unlocked_at: NOW });
    await db.sql`
      INSERT INTO channels (creator_id, platform, platform_channel_id, display_name, verified_via)
      VALUES (${inviterId}, 'twitch', '8900', ${'\u200B'}, 'oauth')
    `;
    const made = await signInCreator(app, signIn({ inviterId }));
    expect(await invitedBy(app, made.creatorId)).toBe('handle_only');
    await set(inviterId, { status: 'closed' });
    expect(await invitedBy(app, made.creatorId)).toBeNull();
  });
});
