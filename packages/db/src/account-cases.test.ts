import { randomUUID } from 'node:crypto';

import type { NoticeText, ReviewWait, SuspensionReason } from '@sp/domain';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  announceClosing,
  callOffClosing,
  closeByFounder,
  confirmSuspension,
  endSuspension,
  endWarning,
  extendReview,
  letCreatorReturn,
  openCaseItems,
  suspendCreator,
  warnCreator,
} from './account-cases';
import type { AccountChange, AccountProblem } from './account-change';
import { creatorCases } from './case-record';
import { closeAccount } from './closing';
import { usableCodes } from './codes';
import { decideQueueItem, getQueueItem, liveEvidence, openQueueItems } from './founder-queue';
import { placeHold, releaseHold } from './holds';
import { markMessageSending, type TransactionalQueue } from './messages';
import { creatorNotices, markNoticesSeen } from './notices';
import { QUEUE_KINDS, type QueueDecision } from './queue-kinds';
import { createSessionStore } from './sessions';
import { ClosedAccountError, signInCreator, type PlatformSignIn } from './sign-in';
import { agreeToTerms } from './terms';
import { atOnce, seedCreator, someoneWaits, useMigratedDatabase } from './test-helpers';

/** Wednesday, 3 March 2027. */
const NOW = new Date('2027-03-03T09:00:00Z');
const day = (days: number, hours = 0) =>
  new Date(NOW.getTime() + (days * 24 + hours) * 60 * 60 * 1000);
/** The daily job, at 05:37 on the morning so many days later. */
const morning = (days: number) => day(days, -3.4);

const notice = (kind: NoticeText['kind'], subject: string): NoticeText => ({
  kind,
  subject,
  body: `${subject}, in more words.`,
});
const PROBLEM = 'Your last stream said nothing of the commission.';
const FACTS = 'Twelve orders with one card, seven of them from one address.';
const FINDING = 'Nine of the orders were theirs.';

/** What founders do about a streamer's account, as the app's role (Creator Terms 27 and 30). */
describe('cases about an account', () => {
  const db = useMigratedDatabase();
  let app: postgres.Sql;
  let ada = '';
  let bo = '';
  let n = 0;
  let creatorId = '';
  let userId = '';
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
  beforeEach(async () => {
    // The daily job looks at every case there is.
    await db.sql`DELETE FROM account_cases`;
    n += 1;
    ({ creatorId, userId } = await seedCreator(db.sql, `case_${n}`));
    await db.sql`
      INSERT INTO creator_codes (code, creator_id, is_primary)
      VALUES (${`CASE_${n}`}, ${creatorId}, true)
    `;
  });

  const by = (now = NOW, more: Partial<AccountChange> = {}): AccountChange => ({
    ...{ creatorId, founderId: ada, requestId: 'req_case', now, ...more },
  });
  const warn = (now = NOW, problem = PROBLEM) =>
    warnCreator(app, queue, { ...by(now), problem, notice: notice('warning', 'Please fix this') });
  const settle = (caseId: string, outcome: 'fixed' | 'dropped', now: Date) =>
    endWarning(app, queue, {
      ...by(now),
      ...{ caseId, outcome, notice: notice('review', 'That is settled') },
    });
  const suspend = (
    why: SuspensionReason,
    {
      now = NOW,
      caseId = null,
      ...more
    }: { now?: Date; caseId?: string | null } & Partial<AccountChange & { withheld: boolean }> = {},
  ) =>
    suspendCreator(app, queue, {
      ...by(now),
      ...{ why, caseId, facts: FACTS, withheld: false, notice: notice('suspension', 'Suspended') },
      ...more,
    });
  const waits = (caseId: string, waitsFor: ReviewWait, now: Date) =>
    extendReview(app, queue, {
      ...by(now),
      ...{ caseId, waitsFor, notice: notice('review', 'What we wait for') },
    });
  const confirm = (caseId: string, now: Date) =>
    confirmSuspension(app, queue, {
      ...by(now),
      ...{ caseId, finding: FINDING },
      notice: ({ closed }) => notice('review', closed ? 'Closed, reviewed' : 'Reviewed'),
    });
  const reinstate = (
    caseId: string | null,
    why: Parameters<typeof endSuspension>[2]['why'],
    now: Date,
  ) =>
    endSuspension(app, queue, {
      ...by(now),
      ...{ caseId, why },
      notice: ({ closed }) => notice('review', closed ? 'Your payouts go on' : 'It works again'),
    });
  const announce = (
    why: Parameters<typeof announceClosing>[2]['why'],
    now: Date,
    caseId: string | null = null,
  ) =>
    announceClosing(app, queue, {
      ...by(now),
      ...{ why, caseId, notice: notice('closing', 'Your account will close') },
    });
  const close = (caseId: string | null, now: Date) =>
    closeByFounder(app, queue, {
      ...by(now),
      ...{ caseId, reason: 'They wrote to us' },
      notice: ({ cause }) => notice('closing', `Closed: ${cause}`),
    });

  /** Sends what waits to go out to them, at `at`. */
  const mailGoes = async (at: Date) => {
    const waiting = await db.sql<{ id: string }[]>`
      SELECT id FROM messages WHERE creator_id = ${creatorId} AND sent_at IS NULL ORDER BY id
    `;
    for (const { id } of waiting) await app.begin((tx) => markMessageSending(tx, id, at));
  };
  const status = async () => {
    const [row] = await db.sql<{ status: string }[]>`
      SELECT status FROM creators WHERE id = ${creatorId}
    `;
    return row?.status;
  };
  /** Whether their payouts are on hold for a suspension. */
  const held = async () => {
    const [last] = await db.sql<{ action: string }[]>`
      SELECT action FROM hold_events WHERE creator_id = ${creatorId} AND reason = 'suspension'
      ORDER BY created_at DESC, id DESC LIMIT 1
    `;
    return last?.action === 'place';
  };
  const only = async () => {
    const cases = await creatorCases(app, creatorId);
    expect(cases).toHaveLength(1);
    const [one] = cases;
    if (!one) throw new Error('no case');
    return one;
  };
  const told = async (now = day(400)) =>
    (await creatorNotices(app, creatorId, now)).map(({ kind, subject }) => [kind, subject]);
  const audited = async () =>
    db.sql<{ actor: string; action: string; reason: string | null; after: unknown }[]>`
      SELECT actor, action, reason, after FROM audit_log
      WHERE entity = ${`creator:${creatorId}`} ORDER BY at, id
    `;
  const refused = (act: Promise<unknown>, code: AccountProblem) =>
    expect(act).rejects.toMatchObject({ name: 'AccountChangeError', code });
  /** The open items about their cases. */
  const items = async () => {
    const mine = (await creatorCases(app, creatorId)).map(({ id }) => id);
    return (await openQueueItems(app)).items.filter(
      ({ kind, subject }) =>
        kind === 'account_case' && mine.includes(subject.slice(subject.indexOf(':') + 1)),
    );
  };

  it('warns them, gives them 14 days from the day our email went, and then lets us suspend', async () => {
    const caseId = await warn();
    expect(await told()).toEqual([['warning', 'Please fix this']]);
    // Our email has not gone yet, so their days have not begun.
    await refused(suspend('not_fixed', { caseId, now: day(100) }), 'too_early');
    await mailGoes(day(1));
    expect((await only()).warning).toMatchObject({
      problem: PROBLEM,
      delivery: { emailedAt: day(1) },
    });
    // The fifteenth day is theirs to its end, wherever they live.
    await refused(suspend('not_fixed', { caseId, now: day(15) }), 'too_early');
    expect(await suspend('not_fixed', { caseId, now: day(16) })).toBe(caseId);

    expect(await status()).toBe('suspended');
    expect(await held()).toBe(true);
    expect(await usableCodes(app, [`CASE_${n}`])).toEqual([]);
    expect(await only()).toMatchObject({
      id: caseId,
      suspension: { at: day(16), reason: 'not_fixed', facts: FACTS, withheld: false },
      suspendedBy: { id: ada, email: 'ada@example.com' },
      ended: null,
    });
    expect(await told()).toEqual([
      ['suspension', 'Suspended'],
      ['warning', 'Please fix this'],
    ]);
    // Who, what and which: never what we wrote to them, which goes one day.
    const log = await audited();
    expect(log.map(({ actor, action }) => [actor, action])).toEqual([
      [`founder:${ada}`, 'creator.warn'],
      [`founder:${ada}`, 'creator.suspend'],
    ]);
    expect(log[1]?.after).toMatchObject({ case: caseId, why: 'not_fixed', status: 'suspended' });
    expect(JSON.stringify(log)).not.toMatch(/commission|orders|example\.com/);
  });

  it('writes a warning once, however often the button was pressed', async () => {
    const twice = await atOnce(
      db.sql,
      (tx) => tx`SELECT 1 FROM creators WHERE id = ${creatorId} FOR UPDATE`,
      [() => warn(), () => warn()],
    );
    expect(new Set(twice).size).toBe(1);
    expect(await told()).toHaveLength(1);
    expect(await audited()).toHaveLength(1);
    // Something else is another warning.
    await warn(day(1), 'Your page shows a game that is not ours.');
    expect(await creatorCases(app, creatorId)).toHaveLength(2);
  });

  it('settles a warning, and needs no second one if they do it again', async () => {
    const unfounded = await warn();
    await settle(unfounded, 'dropped', day(1));
    await refused(suspend('not_fixed', { now: day(2) }), 'not_warned');
    const caseId = await warn(day(3));
    await settle(caseId, 'fixed', day(4));
    expect((await creatorCases(app, creatorId))[0]).toMatchObject({
      ended: { at: day(4), outcome: 'fixed' },
    });
    await refused(settle(caseId, 'fixed', day(5)), 'changed');
    await refused(suspend('not_fixed', { caseId, now: day(5) }), 'changed');
    // The same thing again (27.6 (a)): a case of its own, at once.
    const again = await suspend('not_fixed', { now: day(5) });
    expect(again).not.toBe(caseId);
    expect(await status()).toBe('suspended');
  });

  it('suspends for fraud, the law and somebody\u2019s age at once, and one of two founders', async () => {
    const both = await atOnce<unknown>(
      db.sql,
      (tx) => tx`SELECT 1 FROM creators WHERE id = ${creatorId} FOR UPDATE`,
      [
        () => suspend('fraud').catch((error: unknown) => error),
        () => suspend('law', { founderId: bo }).catch((error: unknown) => error),
      ],
    );
    expect(both.filter((one) => typeof one === 'string')).toHaveLength(1);
    expect(both).toContainEqual(expect.objectContaining({ code: 'suspended_already' }));
    expect(await told()).toHaveLength(1);
    await refused(warn(day(1)), 'suspended_already');
    await only();
  });

  it('goes on from a warning when it turns out to be fraud', async () => {
    const caseId = await warn();
    expect(await suspend('fraud', { caseId, now: day(1) })).toBe(caseId);
    expect(await only()).toMatchObject({
      warning: { problem: PROBLEM },
      suspension: { at: day(1) },
    });
    // From here on it ends as a suspension does: they stay suspended until then.
    await refused(settle(caseId, 'fixed', day(2)), 'changed');
  });

  it('lets a review wait for somebody, but not for ever', async () => {
    const caseId = await suspend('fraud');
    await waits(caseId, 'streamer', day(20));
    expect((await only()).suspension?.waits).toEqual({ for: 'streamer', toldAt: day(20) });
    await waits(caseId, 'bank', day(49));
    expect(await told()).toHaveLength(3);
    await refused(waits(caseId, 'bank', day(180)), 'too_late');
    await waits(caseId, 'authority', day(180));
    expect(await held()).toBe(true);
  });

  it('pays them again once the review is over, though the account stays suspended', async () => {
    const caseId = await suspend('fraud');
    await confirm(caseId, day(9));
    expect(await status()).toBe('suspended');
    expect(await held()).toBe(false);
    expect((await only()).suspension).toMatchObject({ reviewedAt: day(9), finding: FINDING });
    await expect(
      app`UPDATE account_cases SET finding = 'something else' WHERE id = ${caseId}`,
    ).rejects.toThrow('stays as it was');
    expect((await told())[0]).toEqual(['review', 'Reviewed']);
    await refused(confirm(caseId, day(10)), 'changed');
    await refused(waits(caseId, 'bank', day(10)), 'changed');
  });

  it('ends a suspension for a reason that fits it, and the code works again', async () => {
    const caseId = await suspend('fraud');
    await refused(reinstate(caseId, 'old_enough', day(3)), 'changed');
    // Another founder has done something since the page was opened.
    await refused(reinstate(randomUUID(), 'nothing_wrong', day(3)), 'changed');
    await refused(reinstate(null, 'nothing_wrong', day(3)), 'changed');
    await reinstate(caseId, 'nothing_wrong', day(3));
    expect(await status()).toBe('active');
    expect(await held()).toBe(false);
    expect(await usableCodes(app, [`CASE_${n}`])).toHaveLength(1);
    expect(await only()).toMatchObject({ ended: { at: day(3), outcome: 'lifted' } });
    expect((await told())[0]).toEqual(['review', 'It works again']);
    await refused(reinstate(null, 'nothing_wrong', day(4)), 'changed');
    expect(await told()).toHaveLength(2);
  });

  it('pays somebody too young once a parent agreed, and opens the account when they are old enough', async () => {
    const caseId = await suspend('age');
    await refused(waits(caseId, 'streamer', day(5)), 'changed');
    await confirm(caseId, day(30));
    expect([await status(), await held()]).toEqual(['suspended', false]);
    expect(await openCaseItems(app, morning(200))).toBe(0);
    await reinstate(caseId, 'old_enough', day(400));
    expect(await status()).toBe('active');
  });

  it('closes an account 30 days after they were told, or not if they fix it before', async () => {
    const warned = await warn();
    await mailGoes(NOW);
    await refused(announce('not_fixed', day(16)), 'changed');
    await suspend('not_fixed', { caseId: warned, now: day(16) });
    await announce('not_fixed', day(20), warned);
    // Whether they did it is decided, so their money is theirs again (27.10).
    expect(await held()).toBe(false);
    await refused(announce('bank', day(21)), 'closing_already');
    await refused(close(warned, day(49)), 'too_early');
    await mailGoes(day(20));
    await refused(close(warned, day(49)), 'too_early');
    await reinstate(warned, 'fixed', day(49));
    expect(await status()).toBe('active');
    await refused(close(warned, day(51)), 'changed');
    expect((await only()).ended).toEqual({ at: day(49), outcome: 'lifted' });
  });

  it('calls a closing off: the suspension that it came from stands', async () => {
    const callOff = (caseId: string, now: Date) =>
      callOffClosing(app, queue, {
        ...by(now),
        ...{ caseId, notice: () => notice('review', 'Your account stays open') },
      });
    const warned = await warn();
    await mailGoes(NOW);
    await suspend('not_fixed', { caseId: warned, now: day(16) });
    await announce('not_fixed', day(20), warned);
    await callOff(warned, day(21));
    expect(await only()).toMatchObject({ closing: null, ended: null });
    expect(await status()).toBe('suspended');
    await refused(callOff(warned, day(22)), 'changed');
    // It can be announced again, and then has its 30 days again.
    await announce('not_fixed', day(23), warned);
    await mailGoes(day(23));
    await refused(close(warned, day(52)), 'too_early');
    await reinstate(warned, 'fixed', day(24));

    await announce('program_ends', day(25));
    const [ends] = await creatorCases(app, creatorId);
    await callOff(ends?.id ?? '', day(26));
    expect((await creatorCases(app, creatorId))[0]?.ended).toEqual({
      at: day(26),
      outcome: 'dropped',
    });
  });

  it('tells each notice where its step leaves the account, and whether money still waits', async () => {
    const heard: unknown[] = [];
    const hear = (state: unknown) => {
      heard.push(state);
      return notice('review', 'Heard');
    };
    const other = (action: typeof placeHold) =>
      app.begin((tx) =>
        action(tx, { creatorId }, { reason: 'tax_information', actor: 'system:test', now: NOW }),
      );
    const caseId = await suspend('fraud');
    await other(placeHold);
    await confirmSuspension(app, queue, {
      ...by(day(1)),
      ...{ caseId, finding: 'It was them', notice: hear },
    });
    await endSuspension(app, queue, {
      ...by(day(2)),
      ...{ caseId, why: 'nothing_wrong', notice: hear },
    });
    await other(releaseHold);
    // The programme ends, and meanwhile the account is suspended for something else.
    await announce('program_ends', day(3));
    const [ends] = await creatorCases(app, creatorId);
    const second = await suspend('law', { now: day(4) });
    await callOffClosing(app, queue, { ...by(day(5)), caseId: ends?.id ?? '', notice: hear });
    await closeByFounder(app, queue, { ...by(day(6)), caseId: null, notice: hear });
    await confirmSuspension(app, queue, {
      ...by(day(7)),
      ...{ caseId: second, finding: 'The court says so', notice: hear },
    });
    expect(heard).toEqual([
      { suspended: true, closed: false, held: true },
      { suspended: false, closed: false, held: true },
      { suspended: true, closed: false, held: false },
      { cause: 'asked', suspended: true },
      { suspended: false, closed: true, held: false },
    ]);
  });

  it('closes on the day that was announced, and tells the address that the account had', async () => {
    await announce('bank', NOW);
    await mailGoes(NOW);
    const store = createSessionStore(app, { clock: () => day(30) });
    const { token } = await store.signIn({ userId, method: 'twitch' });
    const { id } = await only();
    await close(id, day(30));

    expect(await status()).toBe('closed');
    expect(await store.read(token)).toBeNull();
    const [closure] = await db.sql`
      SELECT cause, closed_at, suspended FROM creator_closures WHERE creator_id = ${creatorId}
    `;
    expect(closure).toEqual({ cause: 'bank', closed_at: day(30), suspended: false });
    expect(await only()).toMatchObject({ ended: { at: day(30), outcome: 'closed' } });
    expect((await told())[0]).toEqual(['closing', 'Closed: bank']);
    // All other emails to them are gone, and so is the address, but for this one.
    const mail = await db.sql`SELECT recipient FROM messages WHERE creator_id = ${creatorId}`;
    expect(mail).toEqual([{ recipient: `case_${n}@example.com` }]);
    const [owner] = await db.sql`SELECT email FROM users WHERE id = ${userId}`;
    expect(owner).toEqual({ email: null });
    await refused(close(null, day(31)), 'closed');
    await refused(warn(day(31)), 'closed');
    expect(JSON.stringify(await audited())).not.toContain('example.com');
  });

  it('closes at once for a serious case, once the review has confirmed it', async () => {
    const caseId = await suspend('fraud');
    await refused(close(caseId, day(1)), 'changed');
    await confirm(caseId, day(2));
    await close(caseId, day(2));
    const [closure] = await db.sql`
      SELECT cause, suspended FROM creator_closures WHERE creator_id = ${creatorId}
    `;
    expect(closure).toEqual({ cause: 'serious_case', suspended: true });
    expect(await only()).toMatchObject({ ended: { outcome: 'closed' } });
  });

  it('closes because they wrote to us, and leaves the review of a suspension open', async () => {
    const caseId = await suspend('fraud');
    const other = await seedCreator(db.sql, `stays_${n}`);
    await close(null, day(3));
    expect(await status()).toBe('closed');
    expect(await only()).toMatchObject({ id: caseId, ended: null });
    // What it holds back is still decided by that review, within its days (27.12).
    expect(await held()).toBe(true);
    expect(await openCaseItems(app, morning(24))).toBe(1);
    await refused(letCreatorReturn(app, by(day(24))), 'under_review');
    await reinstate(caseId, 'nothing_wrong', day(24));
    expect(await status()).toBe('closed');
    expect(await held()).toBe(false);
    expect((await told())[0]).toEqual(['review', 'Your payouts go on']);
    const [closure] = await db.sql`
      SELECT suspended FROM creator_closures WHERE creator_id = ${creatorId}
    `;
    expect(closure).toEqual({ suspended: false });
    expect(await items()).toEqual([]);
    const [stays] = await db.sql`SELECT status FROM creators WHERE id = ${other.creatorId}`;
    expect(stays).toEqual({ status: 'active' });
  });

  it('ends the case of a closed account when the review confirms the problem', async () => {
    const caseId = await suspend('fraud');
    await closeAccount(app, { userId, scope: 'account', now: day(1) });
    await confirm(caseId, day(5));
    expect(await only()).toMatchObject({
      suspension: { reviewedAt: day(5) },
      ended: { at: day(5), outcome: 'closed' },
    });
    expect((await told())[0]).toEqual(['review', 'Closed, reviewed']);
    expect(await held()).toBe(false);
  });

  describe('somebody whose account we closed', () => {
    let twitchId = 910_000;
    const signUp = (): PlatformSignIn => {
      twitchId += 1;
      return {
        ...{ provider: 'twitch', subject: `${twitchId}`, email: `back_${twitchId}@stream.test` },
        scopes: ['user:read:email'],
        channel: {
          ...{ platform: 'twitch', platformChannelId: `${twitchId}` },
          ...{ displayName: `Back ${twitchId}`, name: `back${twitchId}` },
        },
        ...{ lead: null, inviterId: null, signupsOpen: true, now: NOW },
      };
    };

    it('comes back once a founder lets them, and to nothing that was suspended', async () => {
      const person = signUp();
      const made = await signInCreator(app, person);
      await agreeToTerms(app, {
        ...{ userId: made.userId, document: 'creator', version: '1.0', now: NOW },
      });
      creatorId = made.creatorId;
      const caseId = await suspend('fraud');
      await confirm(caseId, day(1));
      await close(caseId, day(1));
      const back = () => signInCreator(app, { ...person, now: day(40) });
      await expect(back()).rejects.toBeInstanceOf(ClosedAccountError);
      await letCreatorReturn(app, by(day(39), { reason: 'They wrote, and Bo agrees' }));
      await refused(letCreatorReturn(app, by(day(39))), 'no_change');
      const again = await back();
      expect(again).toMatchObject({ creatorId, code: made.code, reopened: true });
      expect(await status()).toBe('active');
      expect((await audited()).slice(-2)).toMatchObject([
        { action: 'creator.may_return', reason: 'They wrote, and Bo agrees' },
        { action: 'creator.come_back', actor: 'system:sign-in' },
      ]);
    });

    it('finds it suspended if they had closed it so, until a founder ends that', async () => {
      const person = signUp();
      const made = await signInCreator(app, person);
      creatorId = made.creatorId;
      const caseId = await suspend('fraud');
      await confirm(caseId, day(1));
      await closeAccount(app, { userId: made.userId, scope: 'account', now: day(2) });
      await refused(letCreatorReturn(app, by(day(3))), 'no_change');
      await signInCreator(app, { ...person, now: day(40) });
      expect(await status()).toBe('suspended');
      // With the case that it was suspended for, which a founder can still close it over (30.10 (b)).
      expect(await only()).toMatchObject({ id: caseId, ended: null });
      await refused(reinstate(null, 'nothing_wrong', day(41)), 'changed');
      await reinstate(caseId, 'nothing_wrong', day(41));
      expect(await status()).toBe('active');
    });

    describe('or who left by themselves, and finds their case where it was (30.7)', () => {
      /** Somebody who agreed to the terms. They leave and come back. */
      const joins = async () => {
        const person = signUp();
        const made = await signInCreator(app, person);
        creatorId = made.creatorId;
        const agree = (id: string, now: Date) =>
          agreeToTerms(app, { userId: id, document: 'creator', version: '1.0', now });
        await agree(made.userId, NOW);
        return {
          leaves: (now: Date) => closeAccount(app, { userId: made.userId, scope: 'account', now }),
          returns: async (now: Date) => {
            const back = await signInCreator(app, { ...person, now });
            expect(back).toMatchObject({ creatorId, reopened: true });
            await agree(back.userId, now);
          },
        };
      };

      it('a warning goes on, and its 14 days are those from our first notice (27.5)', async () => {
        const { leaves, returns } = await joins();
        const caseId = await warn();
        await mailGoes(NOW);
        await leaves(day(13));
        expect(await only()).toMatchObject({ ended: { outcome: 'closed' } });
        expect(await openCaseItems(app, morning(20))).toBe(0);
        await returns(day(14));
        // The email that told them is gone with the account, and the day on which it went is not.
        expect((await only()).warning?.delivery).toMatchObject({ emailedAt: NOW });
        await refused(suspend('not_fixed', { caseId, now: day(14) }), 'too_early');
        expect(await openCaseItems(app, morning(16))).toBe(1);
        expect(await suspend('not_fixed', { caseId, now: day(16) })).toBe(caseId);
        expect(await status()).toBe('suspended');
      });

      it('one that had not reached them begins when their dashboard shows it (34.8)', async () => {
        const { leaves, returns } = await joins();
        const caseId = await warn();
        await leaves(day(1));
        await returns(day(2));
        expect((await only()).warning?.delivery).toMatchObject({
          ...{ emailedAt: null, undelivered: true, shownAt: null },
        });
        const [last] = await creatorNotices(app, creatorId, day(2));
        const seen = { newest: last?.id ?? '', read: false, now: day(2) };
        await markNoticesSeen(app, creatorId, seen);
        await refused(suspend('not_fixed', { caseId, now: day(16) }), 'too_early');
        expect(await suspend('not_fixed', { caseId, now: day(17) })).toBe(caseId);
      });

      it('a closing that was announced still comes, on its day', async () => {
        const { leaves, returns } = await joins();
        await announce('law', NOW);
        await mailGoes(NOW);
        const { id } = await only();
        await leaves(day(5));
        await returns(day(6));
        await refused(close(id, day(29)), 'too_early');
        expect(await openCaseItems(app, morning(31))).toBe(1);
        await close(id, day(31));
        const [closure] = await db.sql`
          SELECT cause FROM creator_closures WHERE creator_id = ${creatorId} AND reopened_at IS NULL
        `;
        // From now on it is for us to let them back.
        expect(closure).toEqual({ cause: 'law' });
      });

      it('one whose review ended while they were away, too, and only once', async () => {
        const { leaves, returns } = await joins();
        const caseId = await suspend('fraud');
        await leaves(day(1));
        await confirm(caseId, day(5));
        await returns(day(6));
        expect(await status()).toBe('suspended');
        await close(caseId, day(7));
        expect(await only()).toMatchObject({ ended: { at: day(7), outcome: 'closed' } });
        const [closure] = await db.sql`
          SELECT cause FROM creator_closures WHERE creator_id = ${creatorId} AND reopened_at IS NULL
        `;
        expect(closure).toEqual({ cause: 'serious_case' });
        // We closed it, so that is how the case ended, also once they may come back.
        await letCreatorReturn(app, by(day(50)));
        await returns(day(51));
        expect(await status()).toBe('active');
        expect(await only()).toMatchObject({ ended: { at: day(7), outcome: 'closed' } });
        await expect(
          app`UPDATE account_cases SET ended_at = NULL, outcome = NULL, facts = 'x' WHERE id = ${caseId}`,
        ).rejects.toThrow('stays as it was');
      });
    });
  });

  describe('in the founders\u2019 queue', () => {
    it('comes up when the days of a warning are over, once', async () => {
      const caseId = await warn();
      await mailGoes(NOW);
      expect(await openCaseItems(app, morning(15))).toBe(0);
      const runs = await Promise.all([1, 2, 3].map(() => openCaseItems(app, morning(16))));
      expect(runs.sort()).toEqual([0, 0, 1]);
      const [item] = await items();
      expect(item).toMatchObject({
        urgent: false,
        evidence: { page: `@case_${n}`, waits: 'fix_over' },
      });
      // A founder looked, and leaves it for now: it comes back next week.
      await decideQueueItem(app, item?.id ?? '', {
        ...{ founderId: ada, decision: 'looked', now: day(16) },
      });
      expect(await openCaseItems(app, morning(17))).toBe(0);
      expect(await openCaseItems(app, morning(19))).toBe(1);
      await suspend('not_fixed', { caseId, now: day(19) });
      expect(await items()).toEqual([]);
    });

    it('is done with once a founder acts on the profile', async () => {
      const caseId = await suspend('fraud');
      await openCaseItems(app, morning(5));
      const [item] = await items();
      await waits(caseId, 'bank', day(5));
      expect(await items()).toEqual([]);
      const decided = await getQueueItem(app, item?.id ?? '');
      expect(decided?.outcome).toMatchObject({ by: 'founder', decision: 'looked' });
      expect(await openCaseItems(app, morning(6))).toBe(0);
    });

    it('says urgently that a review has to be over soon, and what it is about', async () => {
      const caseId = await suspend('fraud');
      await db.sql`UPDATE account_cases SET looked_at = ${day(22)} WHERE id = ${caseId}`;
      expect(await openCaseItems(app, morning(24))).toBe(1);
      const [item] = await items();
      expect(item).toMatchObject({
        subject: `account_deadline:${caseId}`,
        ...{ urgent: true, evidence: { waits: 'deadline' } },
      });
      if (!item) throw new Error('no item');
      const sealing = { current: '1', keys: new Map() } as never;
      expect(await liveEvidence({ sql: app, sealing }, item)).toEqual([
        {
          heading: 'The case',
          rows: [
            { label: 'Streamer', value: { creator: creatorId, text: `@case_${n}` } },
            { label: 'The review has to be over by', value: { at: day(30).toISOString() } },
          ],
          text: FACTS,
        },
      ]);
    });

    it('has a daily job that waits for no founder who is deciding an item', async () => {
      await warn();
      await mailGoes(NOW);
      await openCaseItems(app, morning(16));
      const [item] = await items();
      const { account_case: kind } = QUEUE_KINDS;
      const { looked } = kind.decisions as Record<'looked', QueueDecision<unknown>>;
      // The item is decided and not yet committed, and the case is what the founder wants next.
      const apply: typeof looked.apply = async (context) => {
        expect(await openCaseItems(app, morning(24))).toBe(0);
        return looked.apply?.(context);
      };
      await decideQueueItem(
        app,
        item?.id ?? '',
        { founderId: ada, decision: 'looked', now: day(24) },
        { ...QUEUE_KINDS, account_case: { ...kind, decisions: { looked: { ...looked, apply } } } },
      );
      expect(await items()).toEqual([]);
    });

    it.each<[string, (caseId: string) => Promise<unknown>]>([
      ['suspended', (caseId) => suspend('not_fixed', { caseId, now: day(16) })],
      ['closed', () => close(null, day(16))],
    ])('is done with once the account is %s, by one founder after another', async (then, act) => {
      const caseId = await warn();
      await mailGoes(NOW);
      await openCaseItems(app, morning(16));
      const [item] = await items();
      const id = item?.id ?? '';
      let acting: Promise<unknown> | undefined;
      // Somebody who decides the item in the queue holds that, and wants the case after it.
      await db.sql.begin(async (tx) => {
        await tx`SELECT FROM founder_queue_items WHERE id = ${id} FOR UPDATE`;
        acting = act(caseId);
        await someoneWaits(db.sql);
        await tx`UPDATE account_cases SET looked_at = ${day(16)} WHERE id = ${caseId}`;
      });
      await acting;
      expect(await status()).toBe(then);
      expect(await items()).toEqual([]);
      expect((await getQueueItem(app, id))?.outcome).toMatchObject({ decision: 'looked' });
    });

    it('never comes up for a case that a founder ends at the same moment', async () => {
      const caseId = await suspend('fraud');
      let job: Promise<number> | undefined;
      await app.begin(async (tx) => {
        await tx`SELECT FROM account_cases WHERE id = ${caseId} FOR UPDATE`;
        job = openCaseItems(app, morning(5));
        expect(await job).toBe(0);
      });
      expect(await items()).toEqual([]);
    });
  });

  it('decides one thing after the other when a founder acts as the streamer closes', async () => {
    const caseId = await suspend('fraud');
    let closing: Promise<unknown> | undefined;
    let lifting: Promise<unknown> | undefined;
    await db.sql.begin(async (tx) => {
      await tx`SELECT 1 FROM creators WHERE id = ${creatorId} FOR UPDATE`;
      closing = closeAccount(app, { userId, scope: 'account', now: day(2) });
      await someoneWaits(db.sql);
      lifting = reinstate(caseId, 'nothing_wrong', day(2));
      await new Promise((next) => setTimeout(next, 50));
    });
    await Promise.all([closing, lifting]);
    expect(await status()).toBe('closed');
    expect(await held()).toBe(false);
    const [closure] = await db.sql`
      SELECT suspended FROM creator_closures WHERE creator_id = ${creatorId}
    `;
    expect(closure).toEqual({ suspended: false });
  });

  it('keeps what was decided as it was, also for the app itself', async () => {
    const caseId = await suspend('law');
    for (const change of [
      app`UPDATE account_cases SET facts = 'something else' WHERE id = ${caseId}`,
      app`UPDATE account_cases SET suspended_for = 'age' WHERE id = ${caseId}`,
    ]) {
      await expect(change).rejects.toThrow('stays as it was');
    }
    await expect(app`UPDATE account_cases SET problem = 'x'`).rejects.toThrow('permission denied');
    await expect(app`DELETE FROM account_cases`).rejects.toThrow('permission denied');
    await reinstate(caseId, 'law_over', day(1));
    await expect(
      app`UPDATE account_cases SET ended_at = NULL, outcome = NULL WHERE id = ${caseId}`,
    ).rejects.toThrow('stays as it was');
    await refused(
      warnCreator(app, queue, {
        ...by(NOW, { creatorId: randomUUID() }),
        ...{ problem: 'x', notice: notice('warning', 'x') },
      }),
      'not_found',
    );
  });
});
