import type { NoticeText } from '@sp/domain';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { closeAccount } from './closing';
import { usableCodes } from './codes';
import { correctReferral, moveCode, voidReferral } from './corrections';
import { recordActivation } from './creator-activation';
import { seedOrder } from './fixtures';
import type { TransactionalQueue } from './messages';
import { creatorNotices } from './notices';
import { signInCreator, type PlatformSignIn } from './sign-in';
import { agreeToTerms } from './terms';
import {
  atOnce,
  seedCreator,
  seedPaidOrder,
  someoneWaits,
  useMigratedDatabase,
} from './test-helpers';

const notice = (subject: string): NoticeText => ({ kind: 'review', subject, body: `${subject}.` });

/** What a founder puts right about invites and codes, as the app's role (T48, P13, P33). */
describe('corrections by a founder', () => {
  const db = useMigratedDatabase();
  let app: postgres.Sql;
  let ada = '';
  let bo = '';
  let n = 0;
  const queue: TransactionalQueue = { send: async () => 'job' };

  beforeAll(async () => {
    app = postgres(db.url, {
      max: 6,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    ({ userId: ada } = await seedCreator(db.sql, 'ada'));
    ({ userId: bo } = await seedCreator(db.sql, 'bo_founder'));
    await db.sql`INSERT INTO founders ${db.sql([{ user_id: ada }, { user_id: bo }])}`;
  });
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });
  beforeEach(() => {
    n += 1;
  });

  /** Somebody whose channel is called `name`; their account has `id`, and their code `code`. */
  const signIn = async (
    name: string,
    {
      platform = 'twitch',
      inviterId = null,
    }: { platform?: 'twitch' | 'youtube'; inviterId?: string | null } = {},
  ) => {
    const login = `${name}${n}`.toLowerCase();
    const provider = platform === 'twitch' ? 'twitch' : 'google';
    const who: PlatformSignIn = {
      ...{ provider, subject: `${provider}_${login}`, email: `${provider}.${login}@stream.test` },
      ...{ scopes: [], lead: null, inviterId, signupsOpen: true, now: new Date() },
      channel: { platform, platformChannelId: login, displayName: `${name}${n}`, name: login },
    };
    const { userId, creatorId, code } = await signInCreator(app, who);
    return { userId, id: creatorId, code: code ?? '', who };
  };
  const agree = async (userId: string) =>
    agreeToTerms(app, { userId, document: 'creator', version: '1.0', now: new Date() });
  /** Somebody who has a code that works, and an invite link. */
  const streamer = async (...as: Parameters<typeof signIn>) => {
    const one = await signIn(...as);
    await agree(one.userId);
    await db.sql`UPDATE creators SET invite_unlocked_at = now() WHERE id = ${one.id}`;
    return one;
  };
  const by = (creatorId: string, founderId = ada) => ({
    ...{ creatorId, founderId, reason: 'They told us', requestId: 'req_correct', now: new Date() },
  });
  const correct = (creatorId: string, from: string | null, to: string, founderId = ada) =>
    correctReferral(app, queue, {
      ...by(creatorId, founderId),
      ...{ from, to, notices: { given: notice('Given'), taken: notice('Taken') } },
    });
  const voids = (creatorId: string, from: string) =>
    voidReferral(app, queue, { ...by(creatorId), from, notice: notice('One person') });
  const move = (creatorId: string, code: string, to: string, founderId = ada) =>
    moveCode(app, queue, {
      ...by(creatorId, founderId),
      ...{ code, to },
      notices: {
        moved: ({ code: left, isNew, works }) =>
          notice(`${isNew ? 'New' : 'Kept'} ${left}, ${works ? 'works' : 'later'}`),
        received: notice('Received'),
      },
    });

  const inviter = async (creatorId: string) => {
    const [row] = await db.sql<{ id: string; reason: string | null }[]>`
      SELECT referrer_creator_id AS id, correction_reason AS reason FROM referrals
      WHERE referred_creator_id = ${creatorId}
    `;
    return row ? { ...row } : null;
  };
  const told = async (creatorId: string) =>
    (await creatorNotices(app, creatorId, new Date())).map(({ subject }) => subject);
  const audited = async (id: string) =>
    (
      await db.sql`
        SELECT actor, action, before, after, reason FROM audit_log
        WHERE entity LIKE ${`%:${id}`} AND actor LIKE 'founder:%' ORDER BY at, id
      `
    ).map((row) => ({ ...row }));
  const codes = async (creatorId: string) =>
    (
      await db.sql<{ code: string; is_primary: boolean }[]>`
        SELECT code, is_primary FROM creator_codes WHERE creator_id = ${creatorId}
        ORDER BY is_primary DESC, code
      `
    ).map((row) => [row.code, row.is_primary]);
  const refused = (act: Promise<unknown>, message: string) =>
    expect(act).rejects.toMatchObject({ name: 'CorrectionRefused', message });
  const changed = (act: Promise<unknown>, code = 'changed') =>
    expect(act).rejects.toMatchObject({ name: 'AccountChangeError', code });

  describe('who invited a streamer (T48, Creator Terms 36.10)', () => {
    const active = async (creatorId: string) =>
      (
        await db.sql<{ at: Date; source: string }[]>`
          SELECT occurred_at AS at, source FROM funnel_events
          WHERE subject_id = ${creatorId} AND event = 'referral.first_recruit_activated'
        `
      ).map((row) => ({ ...row }));
    const activate = (creatorId: string, at: Date) =>
      app.begin((tx) => recordActivation(tx, { creatorId, at, source: 'activation_check' }));

    it('is somebody else from then on, and both of them hear of it', async () => {
      const [kim, lea] = [await streamer('Kim'), await streamer('Lea')];
      const nour = await streamer('Nour', { inviterId: kim.id });
      expect(await inviter(nour.id)).toEqual({ id: kim.id, reason: null });
      await correct(nour.id, kim.id, lea.id);
      expect(await inviter(nour.id)).toEqual({ id: lea.id, reason: 'They told us' });
      expect([await told(lea.id), await told(kim.id)]).toEqual([['Given'], ['Taken']]);
      expect(await told(nour.id)).toEqual([]);
      expect(await audited(nour.id)).toEqual([
        {
          actor: `founder:${ada}`,
          action: 'referral.correct',
          before: { referrer_creator_id: kim.id },
          after: { referrer_creator_id: lea.id },
          reason: 'They told us',
        },
      ]);
      // And back again: each time it is news.
      await correct(nour.id, lea.id, kim.id);
      await correct(nour.id, kim.id, lea.id);
      expect(await told(lea.id)).toEqual(['Given', 'Taken', 'Given']);
    });

    it('is no news to somebody who had closed their account', async () => {
      const [kim, lea] = [await streamer('Kim'), await streamer('Lea')];
      const nour = await streamer('Nour', { inviterId: kim.id });
      await closeAccount(app, { userId: kim.userId, scope: 'account', now: new Date() });
      await correct(nour.id, kim.id, lea.id);
      expect([await told(lea.id), await told(kim.id)]).toEqual([['Given'], []]);
    });

    it('is added when nobody was down', async () => {
      const [kim, nour] = [await streamer('Kim'), await streamer('Nour')];
      await correct(nour.id, null, kim.id);
      expect((await inviter(nour.id))?.id).toBe(kim.id);
      expect(await told(kim.id)).toEqual(['Given']);
    });

    it('has invited somebody who is active already, since they became so', async () => {
      const [kim, lea] = [await streamer('Kim'), await streamer('Lea')];
      const nour = await streamer('Nour', { inviterId: kim.id });
      const at = new Date('2026-05-04T10:00:00Z');
      await activate(nour.id, at);
      await correct(nour.id, kim.id, lea.id);
      expect(await active(lea.id)).toEqual([{ at, source: 'console' }]);
      // What was, was: the funnel is a record.
      expect(await active(kim.id)).toEqual([{ at, source: 'activation_check' }]);
      // Their first one counts, whoever comes after.
      const omar = await streamer('Omar', { inviterId: kim.id });
      await activate(omar.id, new Date('2026-05-05T10:00:00Z'));
      await correct(omar.id, kim.id, lea.id);
      expect(await active(lea.id)).toEqual([{ at, source: 'console' }]);
      const pia = await streamer('Pia');
      const quinn = await streamer('Quinn', { inviterId: kim.id });
      await correct(quinn.id, kim.id, pia.id);
      expect(await active(pia.id)).toEqual([]);
      await activate(quinn.id, at);
      expect(await active(pia.id)).toEqual([{ at, source: 'activation_check' }]);
    });

    it.each(['activation', 'correction'])(
      'has that stage once, when the %s comes a moment before the other',
      async (first) => {
        const [kim, lea] = [await streamer('Kim'), await streamer('Lea')];
        const nour = await streamer('Nour', { inviterId: kim.id });
        const acts: (() => Promise<unknown>)[] = [
          () => activate(nour.id, new Date('2026-05-04T10:00:00Z')),
          () => correct(nour.id, kim.id, lea.id),
        ];
        if (first === 'correction') acts.reverse();
        let both: Promise<unknown>[] = [];
        await db.sql.begin(async (tx) => {
          await tx`SELECT 1 FROM creators WHERE id = ${nour.id} FOR UPDATE`;
          both = [acts[0]?.() ?? Promise.resolve()];
          await someoneWaits(db.sql);
          both.push(acts[1]?.() ?? Promise.resolve());
          await new Promise((next) => setTimeout(next, 50));
        });
        await Promise.all(both);
        expect(await active(lea.id)).toHaveLength(1);
      },
    );

    it('stays as it is where the plan says so, and the function says why', async () => {
      const [kim, lea] = [await streamer('Kim'), await streamer('Lea')];
      const nour = await streamer('Nour', { inviterId: kim.id });
      const after = await streamer('Omar');
      await changed(correct(nour.id, null, lea.id));
      await changed(correct(nour.id, lea.id, lea.id));
      await refused(correct(nour.id, kim.id, kim.id), 'That is already the referrer.');
      await refused(correct(nour.id, kim.id, nour.id), 'A streamer cannot refer themself.');
      await refused(
        correct(nour.id, kim.id, after.id),
        'A referrer signs up before the streamer they refer.',
      );
      const joining = await signIn('Joining');
      const late = await streamer('Late');
      await refused(
        correct(late.id, null, joining.id),
        'Whoever has that page has not agreed to the terms yet.',
      );
      await closeAccount(app, { userId: lea.userId, scope: 'account', now: new Date() });
      await refused(
        correct(nour.id, kim.id, lea.id),
        'That account is closed, so it earns no referral share.',
      );
      await changed(correct(lea.id, null, kim.id), 'closed');
      await changed(correct(nour.id, kim.id, '00000000-0000-7000-8000-000000000000'), 'not_found');
      await changed(correct('nobody', null, kim.id), 'not_found');
      await db.sql`UPDATE creators SET created_at = now() - interval '31 days' WHERE id = ${late.id}`;
      await db.sql`UPDATE creators SET created_at = now() - interval '32 days' WHERE id = ${kim.id}`;
      await refused(
        correct(late.id, null, kim.id),
        'A referral can be corrected only within 30 days of sign-up.',
      );
      const sold = await seedPaidOrder(db.sql, `sold${n}`);
      await refused(
        correct(sold.creatorId, sold.referrerId, kim.id),
        "A referral cannot be corrected after the streamer's first credited sale.",
      );
      // Nothing of all that was done, or told.
      expect(await inviter(nour.id)).toEqual({ id: kim.id, reason: null });
      for (const { id } of [kim, lea, nour, after]) expect(await told(id)).toEqual([]);
      expect(await audited(nour.id)).toEqual([]);
    });

    it('is corrected by one of two founders, and the other hears that it changed', async () => {
      const [kim, lea, mo] = [await streamer('Kim'), await streamer('Lea'), await streamer('Mo')];
      const nour = await streamer('Nour', { inviterId: kim.id });
      const both = await atOnce<unknown>(
        db.sql,
        (tx) => tx`SELECT 1 FROM creators WHERE id = ${nour.id} FOR UPDATE`,
        [
          () => correct(nour.id, kim.id, lea.id).catch((error: unknown) => error),
          () => correct(nour.id, kim.id, mo.id, bo).catch((error: unknown) => error),
        ],
      );
      expect(both).toContainEqual(expect.objectContaining({ code: 'changed' }));
      expect(both).toContain(undefined);
      expect(await told(kim.id)).toEqual(['Taken']);
      expect(await audited(nour.id)).toHaveLength(1);
    });

    it('is the streamer themself: no sale pays them for it any more, for good (P33)', async () => {
      const [kim, lea] = [await streamer('Kim'), await streamer('Lea')];
      const nour = await streamer('Nour', { inviterId: kim.id });
      const pays = async () => {
        const [row] = await app<
          { id: string | null }[]
        >`SELECT sale_referrer(${nour.id}, now()) AS id`;
        return row?.id;
      };
      expect(await pays()).toBe(kim.id);
      await changed(voids(nour.id, lea.id));
      await changed(voids(lea.id, kim.id));
      await voids(nour.id, kim.id);
      expect(await pays()).toBeNull();
      const [row] = await db.sql`
        SELECT reason, confirmed_by FROM referral_voids WHERE referred_creator_id = ${nour.id}
      `;
      expect(row).toEqual({ reason: 'They told us', confirmed_by: ada });
      expect([await told(kim.id), await told(nour.id)]).toEqual([['One person'], []]);
      expect(await audited(nour.id)).toMatchObject([
        { actor: `founder:${ada}`, action: 'referral.void', reason: 'They told us' },
      ]);
      await refused(voids(nour.id, kim.id), 'The referral is already voided.');
      await refused(correct(nour.id, kim.id, lea.id), 'A voided referral is final.');
      expect(await told(kim.id)).toHaveLength(1);
    });

    it('is told so also after they closed their account', async () => {
      const kim = await streamer('Kim');
      const nour = await streamer('Nour', { inviterId: kim.id });
      await closeAccount(app, { userId: kim.userId, scope: 'account', now: new Date() });
      await voids(nour.id, kim.id);
      expect(await told(kim.id)).toEqual(['One person']);
    });
  });

  describe('whose a code is (P13, Creator Terms 6.7, 6.8)', () => {
    /** Two streamers whose channels have one name; the first has the code of that name. */
    const twoOfAName = async (platform: 'twitch' | 'youtube' = 'twitch') => {
      const first = await streamer('Maya', { platform });
      const known = await streamer('Maya', {
        platform: platform === 'twitch' ? 'youtube' : 'twitch',
      });
      expect(first.code).toBe(`MAYA${n}`);
      expect(known.code).not.toBe(first.code);
      return { first, known, name: first.code };
    };
    const owner = async (code: string) => (await usableCodes(app, [code]))[0]?.creatorId;

    it.each([
      ['twitch', /^T\d{5}$/],
      ['youtube', /^Y\d{5}$/],
    ] as const)(
      'goes to the channel it names, and its %s streamer has a new one at once',
      async (platform, neutral) => {
        const { first, known, name } = await twoOfAName(platform);
        const reached = await db.sql`
        SELECT count(*)::int AS n FROM funnel_events WHERE event = 'creator.code_issued'
      `;
        await move(first.id, name, known.id);
        expect(await owner(name)).toBe(known.id);
        expect(await codes(known.id)).toEqual([
          [name, true],
          [known.code, false],
        ]);
        const [mine, ...rest] = await codes(first.id);
        expect(rest).toEqual([]);
        expect(mine).toEqual([expect.stringMatching(neutral), true]);
        expect(await owner(String(mine?.[0]))).toBe(first.id);
        expect(await told(first.id)).toEqual([`New ${String(mine?.[0])}, works`]);
        expect(await told(known.id)).toEqual(['Received']);
        const [code] = await db.sql<
          { id: string }[]
        >`SELECT id FROM creator_codes WHERE code = ${name}`;
        expect(await audited(code?.id ?? '')).toMatchObject([
          {
            ...{ actor: `founder:${ada}`, action: 'code.reassign', reason: 'They told us' },
            before: { creator_id: first.id, code: name },
            after: { creator_id: known.id, code: name },
          },
        ]);
        // A sign-in finds it, and makes no other. Nobody signed up a second time.
        expect((await signInCreator(app, first.who)).code).toBe(mine?.[0]);
        expect((await signInCreator(app, known.who)).code).toBe(name);
        expect(
          await db.sql`SELECT count(*)::int AS n FROM funnel_events WHERE event = 'creator.code_issued'`,
        ).toEqual(reached);
        expect((await db.sql`SELECT handle FROM creators WHERE id = ${first.id}`)[0]?.handle).toBe(
          `maya${n}`,
        );
      },
    );

    it('leaves somebody the other code they had, and gives a first one to who had none', async () => {
      const { first, known, name } = await twoOfAName();
      const { creatorId: late } = await seedCreator(db.sql, `late${n}`);
      await db.sql`
        INSERT INTO channels (creator_id, platform, platform_channel_id, verified_via)
        VALUES (${late}, 'twitch', ${`late${n}`}, 'oauth')
      `;
      await move(first.id, name, known.id);
      // The known one goes back to the name that they had.
      await move(known.id, name, first.id);
      expect(await codes(known.id)).toEqual([[known.code, true]]);
      expect(await told(known.id)).toEqual([`Kept ${known.code}, works`, expect.any(String)]);
      // An older one can go as well, and changes nothing about the one that they share.
      const [, older] = await codes(first.id);
      await move(first.id, String(older?.[0]), known.id);
      expect(await codes(first.id)).toEqual([[name, true]]);
      expect((await told(first.id))[0]).toBe(`Kept ${name}, works`);
      await move(first.id, name, late);
      expect(await codes(late)).toEqual([[name, true]]);
      expect(await told(late)).toEqual(['Received']);
    });

    it('says of an account that does not work yet, or not now, that the code comes later', async () => {
      const { first, name } = await twoOfAName();
      const joining = await signIn('Joining');
      await db.sql`UPDATE creators SET status = 'suspended' WHERE id = ${first.id}`;
      await move(first.id, name, joining.id);
      expect(await told(first.id)).toEqual([expect.stringMatching(/^New T\d{5}, later$/)]);
      expect(await codes(joining.id)).toEqual([
        [name, true],
        [joining.code, false],
      ]);
      expect(await owner(name)).toBeUndefined();
    });

    it('is taken from a closed account without a word, and its owner has a new one if they return', async () => {
      const { first, known, name } = await twoOfAName();
      await closeAccount(app, { userId: first.userId, scope: 'account', now: new Date() });
      await move(first.id, name, known.id);
      expect(await owner(name)).toBe(known.id);
      expect(await codes(first.id)).toEqual([]);
      expect(await told(first.id)).toEqual([]);
      const back = await signInCreator(app, first.who);
      expect(back).toMatchObject({ creatorId: first.id, code: expect.stringMatching(/^T\d{5}$/) });
    });

    it('stays where it is once it has sold, and goes to nobody we do not know', async () => {
      const { first, known, name } = await twoOfAName();
      const sold = await seedPaidOrder(db.sql, `coded${n}`);
      const [used] = await db.sql<{ code: string }[]>`
        SELECT code FROM creator_codes WHERE id = ${sold.codeId}
      `;
      await refused(
        move(sold.creatorId, used?.code ?? '', known.id),
        'A code can be reassigned only before it has any credited sale.',
      );
      await refused(move(first.id, name, first.id), 'The code already belongs to that creator.');
      const { creatorId: stranger } = await seedCreator(db.sql, `stranger${n}`);
      await refused(
        move(first.id, name, stranger),
        'Whoever has that page has not proved a channel yet.',
      );
      await changed(move(first.id, known.code, known.id));
      await closeAccount(app, { userId: known.userId, scope: 'account', now: new Date() });
      await refused(move(first.id, name, known.id), 'The account with that page is closed.');
      expect(await codes(first.id)).toEqual([[name, true]]);
      expect(await told(first.id)).toEqual([]);
    });

    // Whoever is on a payment page may have paid already, while the news of it is on its way to us.
    it('waits while somebody is on a payment page with it, since that sale is its present streamer’s', async () => {
      const { first, known, name } = await twoOfAName();
      const { orderId } = await seedOrder(db.sql, { status: 'created', code: name });
      const page = (id: string | null) => db.sql`
        UPDATE orders SET stripe_checkout_session_id = ${id} WHERE id = ${orderId}
      `;
      await page(`cs_${orderId}`);
      await refused(
        move(first.id, name, known.id),
        'Somebody is on a payment page with this code: try again in an hour.',
      );
      expect(await owner(name)).toBe(first.id);
      expect(await told(first.id)).toEqual([]);
      // One that never got its page is nobody's to pay for.
      await page(null);
      await move(first.id, name, known.id);
      expect(await owner(name)).toBe(known.id);
      await page(`cs_${orderId}`);
      await db.sql`UPDATE orders SET status = 'expired' WHERE id = ${orderId}`;
      await move(known.id, name, first.id);
      expect(await owner(name)).toBe(first.id);
    });

    it('goes once, when two founders move it or its streamer signs in at that moment', async () => {
      const { first, known, name } = await twoOfAName();
      const other = await streamer('Other');
      const held = (tx: postgres.TransactionSql) =>
        tx`SELECT 1 FROM creators WHERE id = ${first.id} FOR UPDATE`;
      const done = await atOnce<unknown>(db.sql, held, [
        () => move(first.id, name, known.id).catch((error: unknown) => error),
        () => move(first.id, name, other.id, bo).catch((error: unknown) => error),
        () => signInCreator(app, first.who),
      ]);
      expect(done).toContainEqual(expect.objectContaining({ code: 'changed' }));
      expect(await codes(first.id)).toEqual([[expect.stringMatching(/^T\d{5}$/), true]]);
      expect(await told(first.id)).toHaveLength(1);
    });
  });
});
