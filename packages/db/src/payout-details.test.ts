import { NOTICE_DAYS } from '@sp/config';
import {
  bankDetailsSchema,
  generateKeyEntry,
  listScreener,
  normalizeEmail,
  openBankDetails,
  parseKeyring,
  type BankDetails,
  type NoticeText,
} from '@sp/domain';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { payableLines } from './balances';
import { closeAccount, emptyClosedCreators } from './closing';
import { closeSecondAccount } from './creator-access';
import { seedOrder } from './fixtures';
import { decideQueueItem, liveEvidence } from './founder-queue';
import type { TransactionalQueue } from './messages';
import { payeesToCheck, payeeToCheck } from './payee-record';
import { approveBatch, draftPayouts, payoutBatch, refreshDraft } from './payout-batches';
import {
  confirmPayoutDetails,
  haveTheseDetails,
  holdPayouts,
  payoutDetails,
  payoutDetailsLinkState,
  savePayoutDetails,
  settlePayoutDetails,
  tellHeldPayees,
} from './payout-details';
import { signInCreator, signInKnown } from './sign-in';
import { books, type Streamer } from './test-books';
import { atOnce, useMigratedDatabase } from './test-helpers';

const NOW = new Date('2027-03-01T06:00:00Z');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const daysOn = (days: number) => new Date(NOW.getTime() + days * DAY);
const key = (name: string) => parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, name);
const keys = { sealing: key('SEALING_KEYS'), accounts: key('ACCOUNT_HASH_KEYS') };
const screener = listScreener(['DOE, John Michael']);
const since = (at: Date) => `Since ${at.toISOString().slice(0, 10)}.`;
/** What the notice about new details was asked to say, in the notice itself. */
const notice = (about: { since: Date; first: boolean; underWay: boolean }): NoticeText => ({
  kind: 'hold',
  subject: 'Your next payout is on hold',
  body: `${since(about.since)}${about.first ? ' First.' : ''}${about.underWay ? ' One on its way.' : ''}`,
});
/** The holds that a founder ends. */
const heldNotice = (hold: { reason: string; since: Date; unreached: boolean }): NoticeText => ({
  kind: 'hold',
  subject: `Your payouts are on hold: ${hold.reason}`,
  body: `${since(hold.since)}${hold.unreached ? ' Our email did not arrive.' : ''}`,
});

/** An account at a Swedish bank that ends in 7466, or at a German one in 3000: each `n` is another. */
const accountOf = (country: 'SE' | 'DE', n: number): Extract<BankDetails, { kind: 'iban' }> => {
  const [digits, end, letters] =
    country === 'SE' ? ([16, '7466', '2814'] as const) : ([14, '3000', '1314'] as const);
  const bban = `${String(n).padStart(digits, '0')}${end}`;
  const check = 98n - (BigInt(`${bban}${letters}00`) % 97n);
  return { kind: 'iban', iban: `${country}${String(check).padStart(2, '0')}${bban}` };
};
const SHOWN = { name: 'Maya Lind', country: 'SE', ending: '7466' };
const NEW = { ...SHOWN, ending: '3000' };
/** A link that says nothing of any details. */
const BARE = { first: false, details: null, sameAccount: false, underWay: null };

/** A streamer with two bank accounts that nobody else in this file has. */
interface Earner extends Streamer {
  swedish: ReturnType<typeof accountOf>;
  german: ReturnType<typeof accountOf>;
}

describe('payout details as a streamer gives them (plan 7.4, P10; Creator Terms 16)', () => {
  const db = useMigratedDatabase();
  const book = books(() => db.sql, NOW);
  let app: postgres.Sql;
  let founderId = '';
  let now = NOW;
  let jobs: string[] = [];
  let accounts = 0;
  const queue: TransactionalQueue = {
    send: async (_name, { payload }) => {
      jobs.push((payload as { messageId: string }).messageId);
      return 'job';
    },
  };

  beforeAll(async () => {
    app = postgres(db.url, {
      max: 6,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    const [founder] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES ('ada@group.test', 'ada@group.test') RETURNING id
    `;
    founderId = founder?.id ?? '';
    await db.sql`INSERT INTO founders (user_id) VALUES (${founderId})`;
  });
  afterAll(async () => {
    await app?.end({ timeout: 5 });
  });
  beforeEach(() => {
    [now, jobs] = [NOW, []];
  });

  const withAccounts = (by: Streamer): Earner => {
    accounts += 1;
    return { ...by, swedish: accountOf('SE', accounts), german: accountOf('DE', accounts) };
  };
  /** Somebody with money to pay. */
  const earner = async (inviter?: Streamer): Promise<Earner> => {
    const by = await book.streamer(inviter);
    await book.enoughSales(by, 1000n);
    return withAccounts(by);
  };
  const save = (
    by: Earner,
    more: Partial<{ name: string; country: string; bank: BankDetails }> = {},
  ) =>
    savePayoutDetails(
      app,
      queue,
      { keys, screener },
      {
        ...{ creatorId: by.creatorId, name: 'Maya Lind', country: 'SE', bank: by.swedish },
        ...{ requestId: 'r', now, ...more },
      },
    );
  const shown = (by: Streamer) => payoutDetails(app, keys.sealing, by.creatorId, now);
  const link = (messageId: string, by: Streamer) =>
    payoutDetailsLinkState(app, keys.sealing, { messageId, creatorId: by.creatorId, now });
  const confirm = (messageId: string, by: Streamer) =>
    confirmPayoutDetails(
      app,
      queue,
      { sealing: keys.sealing, screener, notice },
      { messageId, creatorId: by.creatorId, requestId: 'r', now },
    );
  const payable = async (by: Streamer) => (await payableLines(app, by.creatorId, now)).amountCents;
  /** The draft of this month, worked out anew. */
  const draft = async () => {
    await draftPayouts(app, now);
    const [open] = await db.sql<{ id: string }[]>`
      SELECT id FROM payout_batches WHERE status = 'draft'
    `;
    const batchId = open?.id ?? '';
    await refreshDraft(app, { batchId, founderId, now });
    const batch = await payoutBatch(app, batchId, now);
    if (!batch) throw new Error('no draft');
    return batch;
  };
  /** What it pays them; null when they are not in it. */
  const drafted = async (by: Streamer): Promise<bigint | null> =>
    (await draft()).payouts.find(({ creatorId }) => creatorId === by.creatorId)?.amountCents ??
    null;
  const versions = (by: Streamer) => db.sql<
    {
      version: number;
      name: string;
      country: string;
      verifiedAt: Date | null;
      checkedAt: Date | null;
    }[]
  >`
    SELECT version, payout_name AS name, country, verified_at AS "verifiedAt",
      sanctions_checked_at AS "checkedAt"
    FROM payout_profiles WHERE creator_id = ${by.creatorId} ORDER BY version
  `;
  const audited = (by: Streamer) => db.sql<{ action: string; after: object }[]>`
    SELECT action, after FROM audit_log WHERE entity = ${`creator:${by.creatorId}`} ORDER BY id
  `;
  const notices = (by: Streamer) => db.sql<{ subject: string; key: string; body: string }[]>`
    SELECT subject, key, body FROM account_notices WHERE creator_id = ${by.creatorId}
    ORDER BY created_at, id
  `;
  const email = async (id: string) => {
    const [mail] = await db.sql`
      SELECT recipient, template_id AS template, kind FROM messages WHERE id = ${id}
    `;
    return mail;
  };
  const addressOf = async (by: Streamer) => {
    const [user] = await db.sql<
      { email: string }[]
    >`SELECT email FROM users WHERE id = ${by.userId}`;
    return user?.email ?? '';
  };
  /** The email went out, as the job that sends them notes it. */
  const sent = (messageId: string) => db.sql`
    UPDATE messages SET sent_at = ${now}, provider_id = ${`resend_${messageId}`}
    WHERE id = ${messageId}
  `;
  const stopEmails = async (by: Streamer, reason = 'bounce') => db.sql`
    INSERT INTO suppressions (email_normalized, reason, source)
    VALUES (${normalizeEmail(await addressOf(by))}, ${reason}, 'resend')
  `;
  /** Something that happened to their account, as the audit log has it. */
  const happened = (entity: string, action: string, at: Date, after: postgres.JSONValue = null) =>
    db.sql`
      INSERT INTO audit_log (actor, action, entity, after, at)
      VALUES ('system:test', ${action}, ${entity}, ${db.sql.json(after)}, ${at})
    `;
  const signedInBy = (by: Streamer, provider: string, at: Date) =>
    happened(`creator:${by.creatorId}`, 'creator.sign_in_add', at, { provider, identity: 'x' });
  const cameBack = (by: Streamer, at: Date) => db.sql`
    INSERT INTO creator_closures (creator_id, cause, closed_at, reopened_at, closed_user_id)
    VALUES (${by.creatorId}, 'asked', ${new Date(at.getTime() - DAY)}, ${at}, ${by.userId})
  `;
  const decide = (id: string | undefined, decision: string, reason: string | null = null) =>
    decideQueueItem(app, id ?? '', { decision, reason, founderId, now });
  /** The open items of a kind about somebody's details, by the version that each is about. */
  const about = (kind: string, by: Streamer) => db.sql<
    {
      id: string;
      version: number;
      urgent: boolean;
      evidence: { reasons?: { why: string }[]; listed?: string | null };
    }[]
  >`
    SELECT q.id, p.version, q.urgent, q.evidence FROM founder_queue_items q
    JOIN payout_profiles p ON q.subject = 'payout_profile:' || p.id
    WHERE q.kind = ${kind} AND q.status = 'open' AND p.creator_id = ${by.creatorId} ORDER BY p.version
  `;
  /** Why a founder is asked to look at their details, by the version of them. */
  const watched = async (by: Streamer) =>
    (await about('new_details', by)).map(({ version, evidence }) => [
      version,
      ...(evidence.reasons ?? []).map(({ why }) => why),
    ]);
  /** The open items by which the holds on their payouts end. */
  const holdsOf = async (by: Streamer) => {
    const rows = await db.sql<{ id: string; reason: string; urgent: boolean }[]>`
      SELECT id, evidence->>'reason' AS reason, urgent FROM founder_queue_items
      WHERE kind = 'payee_hold' AND status = 'open' AND subject LIKE ${`%:${by.creatorId}`}
      ORDER BY reason
    `;
    return rows.map((row) => ({ ...row }));
  };
  const read = (kind: 'payee_hold' | 'new_details', subject: string) =>
    liveEvidence({ sql: app, sealing: keys.sealing }, { kind, subject });
  /** Gives details, and opens the link that comes. */
  const giveAndConfirm = async (by: Earner, more: Parameters<typeof save>[1] = {}) => {
    jobs = [];
    expect(await save(by, more)).toMatch(/link_sent$/);
    const messageId = jobs[0] ?? '';
    expect(await confirm(messageId, by)).toBe('done');
    return messageId;
  };
  /** Somebody with money to pay, and bank details that count. */
  const payee = async () => {
    const by = await earner();
    await giveAndConfirm(by);
    return by;
  };
  /** Asks for a change, and gives the email whose link confirms it. */
  const change = async (by: Earner, bank: BankDetails = by.german) => {
    jobs = [];
    expect(await save(by, { bank })).toBe('link_sent');
    return jobs[0] ?? '';
  };

  describe('the first ones (16.9)', () => {
    it('are asked for once somebody has earned something, and count once their link is opened', async () => {
      const by = withAccounts(await book.streamer());
      const nothing = { current: null, waiting: null, underWay: null };
      expect(await shown(by)).toEqual({ asked: false, owed: false, ...nothing });
      expect(await save(by)).toBe('nothing_earned');

      await book.enoughSales(by, 1000n);
      expect(await shown(by)).toEqual({ asked: true, owed: true, ...nothing });
      expect(await save(by)).toBe('first_link_sent');
      // Their name is checked meanwhile. Nothing is paid: somebody may have the Twitch account alone.
      expect(await versions(by)).toEqual([
        { version: 1, name: 'Maya Lind', country: 'SE', verifiedAt: null, checkedAt: NOW },
      ]);
      const unconfirmed = { ...SHOWN, state: 'unconfirmed', onHold: false };
      expect(await shown(by)).toEqual({
        ...{ ...nothing, asked: true, owed: true },
        current: { ...unconfirmed, heldUntil: null, countsFrom: null },
      });
      expect(await drafted(by)).toBeNull();

      expect(jobs).toHaveLength(1);
      const [message = ''] = jobs;
      expect(await email(message)).toEqual({
        ...{ recipient: await addressOf(by), template: 'payout.details_confirm', kind: 'service' },
      });
      expect(await link(message, by)).toEqual({
        ...{ ...BARE, state: 'waiting', first: true, details: SHOWN, current: null },
      });
      now = new Date(NOW.getTime() + HOUR);
      expect(await confirm(message, by)).toBe('done');
      expect(await confirm(message, by)).toBe('done');
      expect(await link(message, by)).toEqual({
        ...{ ...BARE, state: 'done', first: true, sameAccount: true },
        ...{ details: SHOWN, current: SHOWN },
      });
      expect((await shown(by)).current).toEqual({
        ...{ ...SHOWN, state: 'ready', onHold: false, heldUntil: null, countsFrom: null },
      });
      // Nothing waits after that, so the next batch pays them.
      expect(await drafted(by)).toBe(3000n);
      expect([(await notices(by)).length, await watched(by)]).toEqual([0, []]);
      // The log says nothing about the person: their country goes with the details.
      expect(await audited(by)).toEqual([
        {
          action: 'payout_profile.add',
          after: { version: 1, checked: 'clear', message, watched: [] },
        },
        { action: 'payout_profile.confirm', after: { version: 1, message, watched: [] } },
      ]);
      // Once more, and nothing happens.
      expect(await save(by)).toBe('unchanged');
      expect(jobs).toHaveLength(1);
    });

    it('are not asked for because the only streamer they invited has sold something (36.18)', async () => {
      const inviter = withAccounts(await book.streamer());
      const recruit = await book.streamer(inviter);
      const nothingNew = async () => {
        expect(await shown(inviter)).toMatchObject({ asked: false, owed: false });
        expect(await save(inviter)).toBe('nothing_earned');
      };
      // Before any batch was prepared: somebody is at the checkout, and then their share is in the books.
      now = daysOn(-20);
      await seedOrder(db.sql, { code: recruit.code, status: 'created', at: daysOn(-21) });
      await nothingNew();
      await book.enoughSales(recruit);
      await nothingNew();
      // With the month's batch it is on their Money page, and here.
      now = daysOn(25);
      await draft();
      expect(await shown(inviter)).toMatchObject({ asked: true, owed: true });
      expect(await save(inviter)).toBe('first_link_sent');
    });

    it('count without the link 7 days after our email went out', async () => {
      const by = await earner();
      await save(by);
      const [message = ''] = jobs;
      // It stays in our queue for ten days: nobody was told, so nothing counts.
      now = daysOn(10);
      await settlePayoutDetails(app, now);
      expect((await shown(by)).current).toMatchObject({ state: 'unconfirmed', countsFrom: null });

      await sent(message);
      expect((await shown(by)).current?.countsFrom).toEqual(daysOn(17));
      now = new Date(daysOn(17).getTime() - 1);
      await settlePayoutDetails(app, now);
      expect(await drafted(by)).toBeNull();
      // The link of a first one works until then: without it, nothing else would.
      expect((await link(message, by))?.state).toBe('waiting');

      now = daysOn(17);
      expect(await settlePayoutDetails(app, now)).toBe(true);
      expect((await shown(by)).current).toMatchObject({ state: 'ready', heldUntil: null });
      expect(await drafted(by)).toBe(3000n);
      expect((await audited(by)).at(-1)).toEqual({
        action: 'payout_profile.count',
        after: { version: 1, days: 7 },
      });
      expect(await confirm(message, by)).toBe('done');
      expect(await notices(by)).toHaveLength(0);
    });

    it('wait for a founder when our email came back', async () => {
      const by = await earner();
      await save(by);
      const [message = ''] = jobs;
      await sent(message);
      await db.sql`
        INSERT INTO email_harm (provider_id, reason, at) VALUES (${`resend_${message}`}, 'bounce', ${now})
      `;
      now = daysOn(1);
      expect(await settlePayoutDetails(app, now)).toBe(true);
      expect((await shown(by)).current).toMatchObject({ state: 'held', onHold: true });
      const [held] = await holdsOf(by);
      expect(held).toMatchObject({ reason: 'details_check', urgent: true });
      // Once, however long nobody looks; and they do not begin to count meanwhile.
      now = daysOn(20);
      await settlePayoutDetails(app, now);
      expect(await holdsOf(by)).toHaveLength(1);
      expect((await versions(by))[0]?.verifiedAt).toBeNull();
      await tellHeldPayees(app, queue, { notice: heldNotice, requestId: 'r', now });
      expect(await notices(by)).toMatchObject([
        {
          subject: 'Your payouts are on hold: details_check',
          body: 'Since 2027-03-02. Our email did not arrive.',
        },
      ]);
      const [payeeShown, holdShown] = await read('payee_hold', `details_check:${by.creatorId}`);
      expect(payeeShown?.rows).toContainEqual({
        label: 'Counts since',
        value: { text: 'Nobody has opened the link in our email yet' },
      });
      expect(holdShown?.text).toContain('did not arrive');

      await decide(held?.id, 'end', 'She told us on her stream that they are hers');
      expect(await drafted(by)).toBe(3000n);
      expect((await shown(by)).current).toMatchObject({ state: 'ready', onHold: false });
    });

    it('also when we have stopped writing to the address before the week is over', async () => {
      const [bounced, left] = [await earner(), await earner()];
      for (const by of [bounced, left]) {
        jobs = [];
        await save(by);
        await sent(jobs[0] ?? '');
      }
      await stopEmails(bounced);
      // They want no tips from us any more. The emails about their money still arrive.
      await stopEmails(left, 'unsubscribe');
      now = daysOn(7);
      await settlePayoutDetails(app, now);
      expect((await shown(bounced)).current?.state).toBe('held');
      expect((await shown(left)).current?.state).toBe('ready');
    });

    describe('of somebody who closes their account meanwhile (30.5)', () => {
      const close = (by: Streamer) =>
        closeAccount(app, { userId: by.userId, scope: 'account', now });
      /** The Twitch account that they signed up with, as it signs in. */
      const twitchOf = async (by: Streamer, email?: string) => {
        const subject = `t-${by.creatorId}`;
        await db.sql`
          INSERT INTO oauth_identities (user_id, provider, provider_subject, scopes)
          VALUES (${by.userId}, 'twitch', ${subject}, '{}')
        `;
        const person = { email: email ?? (await addressOf(by)), scopes: [], channel: null };
        return () =>
          signInCreator(app, {
            ...{ ...person, provider: 'twitch', subject, now },
            ...{ lead: null, inviterId: null, signupsOpen: true },
          });
      };
      const given = async () => {
        const by = await earner();
        jobs = [];
        await save(by);
        return { by, message: jobs[0] ?? '' };
      };
      const minutesOn = (minutes: number) => {
        now = new Date(now.getTime() + minutes * 60_000);
      };
      const bounced = (message: string) => db.sql`
        INSERT INTO email_harm (provider_id, reason, at)
        VALUES (${`resend_${message}`}, 'bounce', ${now})
      `;

      it('count 7 days after our email all the same, and the last payout goes out', async () => {
        const { by, message } = await given();
        await sent(message);
        now = daysOn(1);
        await close(by);
        minutesOn(5);
        await settlePayoutDetails(app, now);
        // Our email arrived: there is nothing to tell them, and nothing for a founder to end.
        await tellHeldPayees(app, queue, { notice: heldNotice, requestId: 'r', now });
        expect([await holdsOf(by), await notices(by)]).toEqual([[], []]);
        now = new Date(daysOn(7).getTime() - 1);
        await settlePayoutDetails(app, now);
        expect(await drafted(by)).toBeNull();
        now = daysOn(7);
        expect(await settlePayoutDetails(app, now)).toBe(true);
        expect(await drafted(by)).toBe(3000n);

        // The email goes with the rest that had to wait, and not before the details count.
        const forget = (days: number) =>
          emptyClosedCreators(app, { before: daysOn(days - 25), now: daysOn(days), limit: 100 });
        expect(await forget(24.9)).toBe(0);
        expect(await forget(25.1)).toBe(1);
        expect(await email(message)).toBeUndefined();
      });

      it('count from when it went out, if it had not when they closed it', async () => {
        const { by, message: replaced } = await given();
        await sent(replaced);
        jobs = [];
        await save(by, { bank: by.german });
        const [message = ''] = jobs;
        await close(by);
        // The link of the first email leads nowhere any more, so that one goes with the account.
        expect([await email(replaced), await email(message)]).toMatchObject([
          undefined,
          { template: 'payout.details_confirm' },
        ]);
        minutesOn(5);
        await settlePayoutDetails(app, now);
        expect(await holdsOf(by)).toEqual([]);
        now = daysOn(2);
        await sent(message);
        now = daysOn(8);
        await settlePayoutDetails(app, now);
        expect((await versions(by)).at(-1)).toMatchObject({ verifiedAt: null });
        now = daysOn(9);
        await settlePayoutDetails(app, now);
        expect((await versions(by)).at(-1)).toMatchObject({ verifiedAt: daysOn(9) });
      });

      it('say so when they come back, and the link still works', async () => {
        const { by, message } = await given();
        const signIn = await twitchOf(by);
        await sent(message);
        now = daysOn(1);
        await close(by);
        now = daysOn(2);
        expect(await signIn()).toMatchObject({ creatorId: by.creatorId, reopened: true });
        expect((await shown(by)).current).toMatchObject({
          ...{ state: 'unconfirmed', countsFrom: daysOn(7) },
        });
        expect((await link(message, by))?.state).toBe('waiting');
        // Then it is a case of 16.9 (a): 7 days, and a founder has a look.
        expect(await confirm(message, by)).toBe('done');
        expect(await watched(by)).toEqual([[1, 'came_back']]);
        expect((await shown(by)).current).toMatchObject({ heldUntil: daysOn(9) });
      });

      it('wait for a founder when it bounced, also after the closing, and on another address', async () => {
        const [closed, back] = [await given(), await given()];
        const signIn = await twitchOf(back.by, 'another.address@stream.test');
        for (const { by, message } of [closed, back]) {
          await sent(message);
          await close(by);
          await bounced(message);
        }
        minutesOn(5);
        expect(await signIn()).toMatchObject({ reopened: true });
        await settlePayoutDetails(app, now);
        for (const { by } of [closed, back]) {
          expect(await holdsOf(by)).toMatchObject([{ reason: 'details_check', urgent: true }]);
        }
        // For as long as nobody has decided, and the job finds nothing to do for them every day.
        now = daysOn(40);
        await settlePayoutDetails(app, now);
        expect(await versions(closed.by)).toMatchObject([{ verifiedAt: null }]);
        const old = { before: daysOn(15), now, limit: 100 };
        await emptyClosedCreators(app, old);
        expect(await emptyClosedCreators(app, old)).toBe(0);
        const [held] = await holdsOf(closed.by);
        await decide(held?.id, 'end', 'She told us on her stream that they are hers');
        expect(await versions(closed.by)).toMatchObject([{ verifiedAt: now }]);
        expect(await emptyClosedCreators(app, old)).toBe(1);
      });

      it('hold their payout as before, and tell them of it although the account is closed', async () => {
        const { by, message } = await given();
        await sent(message);
        await signedInBy(by, 'google', now);
        await confirm(message, by);
        // Whoever opened the link closes the account before our notice about it has gone.
        const [, notice = ''] = jobs;
        await close(by);
        expect(await email(message)).toBeUndefined();
        expect(await email(notice)).toMatchObject({ template: 'account.notice' });
        now = new Date(daysOn(7).getTime() - 1);
        await settlePayoutDetails(app, now);
        expect(await payable(by)).toBe(0n);
        now = daysOn(7);
        await settlePayoutDetails(app, now);
        expect(await payable(by)).toBe(3000n);
      });

      it('also those of a second account that a founder closes', async () => {
        const [stays, { by, message }] = [await earner(), await given()];
        await sent(message);
        await closeSecondAccount(app, queue, {
          ...{ creatorId: stays.creatorId, secondId: by.creatorId, founderId },
          ...{ reason: 'They wrote from both', requestId: 'r', now },
          notices: () => ({
            stays: { kind: 'sign_in', subject: 'One account', body: 'This one.' },
            closes: { kind: 'closing', subject: 'Closed', body: 'Not this one.' },
          }),
        });
        now = daysOn(7);
        await settlePayoutDetails(app, now);
        expect(await holdsOf(by)).toEqual([]);
        expect(await drafted(by)).toBe(3000n);
      });
    });

    it('can be given once more before anybody opened the link, which then leads nowhere', async () => {
      const by = await earner();
      await save(by);
      const [first = ''] = jobs;
      now = new Date(NOW.getTime() + HOUR);
      // The very same ones: they may have deleted the email.
      expect(await save(by)).toBe('first_link_sent');
      now = new Date(NOW.getTime() + 2 * HOUR);
      expect(await save(by, { bank: by.german })).toBe('first_link_sent');
      expect(await link(first, by)).toEqual({ ...BARE, state: 'replaced', current: null });
      expect(await confirm(first, by)).toBe('replaced');
      expect((await versions(by)).map(({ verifiedAt }) => verifiedAt)).toEqual([null, null, null]);
      expect(await confirm(jobs[2] ?? '', by)).toBe('done');
      // It was no change, since nothing counted before.
      expect((await shown(by)).current).toMatchObject({ ...NEW, state: 'ready', heldUntil: null });
      expect(await drafted(by)).toBe(3000n);
    });

    it('are not taken while our emails do not reach them', async () => {
      const by = await earner();
      await stopEmails(by);
      expect(await save(by)).toBe('email_stopped');
      expect(await versions(by)).toHaveLength(0);
    });
  });

  it('knows the details that it has, in every part of them', async () => {
    const by = await payee();
    const given = { creatorId: by.creatorId, name: 'Maya Lind', country: 'SE' };
    const have = (more: Partial<typeof given & { bank: BankDetails }> = {}) =>
      haveTheseDetails(app, keys, { ...given, bank: by.swedish, ...more });
    expect(await have()).toBe(true);
    expect(await have({ name: 'Maya Lindh' })).toBe(false);
    expect(await have({ country: 'NO' })).toBe(false);
    expect(await have({ bank: by.german })).toBe(false);

    // A wrong branch can be put right: it is the same account, and another place to send money to.
    const at = (bic: string) =>
      bankDetailsSchema.parse({ kind: 'swift', bic, accountNumber: '003-12345678' });
    await confirm(await change(by, at('ROYCCAT2001')), by);
    expect(await save(by, { bank: at('ROYCCAT2001') })).toBe('unchanged');
    expect(await link(await change(by, at('ROYCCAT2002')), by)).toMatchObject({
      ...{ state: 'waiting', first: false, sameAccount: true },
    });
  });

  it('keeps the account only sealed and hashed, and its end sealed by itself', async () => {
    const by = await payee();
    const [row] = await db.sql<{ details: Buffer; end: Buffer; version: number; all: string }[]>`
      SELECT bank_details_encrypted AS details, ending_encrypted AS end, key_version AS version,
        p::text AS all
      FROM payout_profiles p WHERE creator_id = ${by.creatorId}
    `;
    expect(by.swedish.iban).toMatch(/^SE\d{18}7466$/);
    expect(row?.all).not.toContain(by.swedish.iban);
    expect(row?.end.includes('7466')).toBe(false);
    const sealed = { ciphertext: row?.details ?? Buffer.alloc(0), keyVersion: row?.version ?? 0 };
    const of = { creatorId: by.creatorId, version: 1 };
    expect(openBankDetails(keys.sealing, sealed, of)).toEqual(by.swedish);
  });

  it('sends a link for a change, and pays to the old account until it is opened', async () => {
    const by = await payee();
    now = new Date(NOW.getTime() + HOUR);
    const messageId = await change(by);
    expect(await email(messageId)).toEqual({
      ...{ recipient: await addressOf(by), template: 'payout.details_confirm', kind: 'service' },
    });
    expect(await versions(by)).toHaveLength(1);
    expect((await shown(by)).waiting).toEqual({
      ending: '3000',
      until: new Date(now.getTime() + 24 * HOUR),
    });
    expect(await payable(by)).toBe(3000n);
    // Whoever opens the link sees whose account it is, beside the one that counts now.
    expect(await link(messageId, by)).toEqual({
      ...{ ...BARE, state: 'waiting', details: NEW, current: SHOWN },
    });

    now = new Date(now.getTime() + 2 * HOUR);
    expect(await confirm(messageId, by)).toBe('done');
    expect(await confirm(messageId, by)).toBe('done');
    expect(await link(messageId, by)).toEqual({
      ...{ ...BARE, state: 'done', details: NEW, current: NEW, sameAccount: true },
    });
    expect(await shown(by)).toEqual({
      ...{ asked: true, owed: true },
      current: {
        ...{ ...NEW, state: 'ready', onHold: false },
        ...{ heldUntil: new Date(now.getTime() + 7 * DAY), countsFrom: null },
      },
      ...{ waiting: null, underWay: null },
    });
    expect((await versions(by)).map(({ version }) => version)).toEqual([1, 2]);
    expect((await audited(by)).at(-1)).toEqual({
      action: 'payout_profile.change',
      after: { version: 2, checked: 'clear', message: messageId, watched: [] },
    });

    // Changed once more: the old link does not say any longer that this account counts.
    now = new Date(now.getTime() + DAY);
    await confirm(await change(by, by.swedish), by);
    expect(await link(messageId, by)).toEqual({ ...BARE, state: 'outdated', current: SHOWN });
    expect(await confirm(messageId, by)).toBe('outdated');
  });

  it('holds the next payout for 7 days after a change, tells them, and ends by itself', async () => {
    const by = await payee();
    const messageId = await change(by);
    await confirm(messageId, by);
    expect(await payable(by)).toBe(0n);
    expect(await notices(by)).toEqual([
      {
        subject: 'Your next payout is on hold',
        ...{ key: `bank_change:${messageId}`, body: 'Since 2027-03-01.' },
      },
    ]);

    now = new Date(NOW.getTime() + NOTICE_DAYS.bankChange * DAY - 1);
    await settlePayoutDetails(app, now);
    expect(await payable(by)).toBe(0n);
    now = new Date(now.getTime() + 1);
    expect(await settlePayoutDetails(app, now)).toBe(true);
    expect(await payable(by)).toBe(3000n);
    expect(await settlePayoutDetails(app, now)).toBe(false);
  });

  it('begins the 7 days again with a second change', async () => {
    const by = await payee();
    await confirm(await change(by), by);
    now = daysOn(5);
    await confirm(await change(by, by.swedish), by);
    now = daysOn(8);
    await settlePayoutDetails(app, now);
    expect(await payable(by)).toBe(0n);
    now = daysOn(12);
    await settlePayoutDetails(app, now);
    expect(await payable(by)).toBe(3000n);
  });

  it('forgets a change whose link nobody opened within a day, and one that another took over', async () => {
    const by = await payee();
    const first = await change(by);
    now = new Date(NOW.getTime() + 60_000);
    const second = await change(by, {
      ...{ kind: 'us', routingNumber: '021000021', accountNumber: '12345678' },
    });
    expect(await link(first, by)).toEqual({ ...BARE, state: 'replaced', current: SHOWN });
    expect(await confirm(first, by)).toBe('replaced');
    expect((await link(second, by))?.details?.ending).toBe('5678');

    now = new Date(NOW.getTime() + 60_000 + DAY);
    expect((await link(second, by))?.state).toBe('expired');
    expect(await confirm(second, by)).toBe('expired');
    expect((await shown(by)).waiting).toBeNull();
    await settlePayoutDetails(app, now);
    // Forgotten by the job, and still a link that nobody opened in time: nobody entered other details.
    expect(await link(second, by)).toEqual({ ...BARE, state: 'expired', current: SHOWN });
    expect(await confirm(second, by)).toBe('expired');
    expect(
      await db.sql`SELECT 1 FROM payout_detail_changes WHERE creator_id = ${by.creatorId}`,
    ).toHaveLength(0);
    expect(await versions(by)).toHaveLength(1);
    expect(await payable(by)).toBe(3000n);
  });

  it('gives a link nothing to do in another account, and is none for another email', async () => {
    const [by, other] = [await payee(), await payee()];
    const messageId = await change(by);
    const elsewhere = { ...BARE, state: 'other_account', current: null };
    expect(await link(messageId, other)).toEqual(elsewhere);
    expect(await confirm(messageId, other)).toBe('other_account');
    expect(await versions(by)).toHaveLength(1);
    const [mail] = await db.sql<{ id: string }[]>`
      INSERT INTO messages (recipient, creator_id, kind, template_id, idempotency_key)
      VALUES ('x@example.test', ${by.creatorId}, 'service', 'account.notice', 'notice:other') RETURNING id
    `;
    expect(await link(mail?.id ?? '', by)).toBeNull();
  });

  it('makes one version of it when the button is pressed twice at once', async () => {
    const by = await payee();
    const messageId = await change(by);
    const outcomes = await atOnce(
      db.sql,
      (tx) => tx`SELECT 1 FROM creators WHERE id = ${by.creatorId} FOR UPDATE`,
      [() => confirm(messageId, by), () => confirm(messageId, by)],
    );
    expect(outcomes).toEqual(['done', 'done']);
    expect(await versions(by)).toHaveLength(2);
  });

  const approve = ({ id: batchId, digest }: { id: string; digest: string }) =>
    approveBatch(app, queue, { batchId, digest, founderId, requestId: 'r', now });

  it('takes a payout out of a drafted batch whose payee changes the account meanwhile', async () => {
    const by = await payee();
    const before = await draft();
    const isIn = ({ payouts }: { payouts: { creatorId: string }[] }) =>
      payouts.some(({ creatorId }) => creatorId === by.creatorId);
    expect(isIn(before)).toBe(true);
    await confirm(await change(by), by);
    expect(await approve(before)).toBe('changed');
    const after = await payoutBatch(app, before.id, now);
    expect(after && isIn(after)).toBe(false);
  });

  it('pays by no details that the founder has not seen, when both act at the same moment', async () => {
    const by = await payee();
    now = new Date('2027-04-01T06:00:00Z');
    const batch = await draft();
    const messageId = await change(by);
    const [approved, confirmed] = await atOnce<string | null>(
      db.sql,
      (tx) => tx`SELECT 1 FROM creators WHERE id = ${by.creatorId} FOR UPDATE`,
      [() => approve(batch), () => confirm(messageId, by)],
    );
    expect(confirmed).toBe('done');
    // Whoever comes second finds what the other did: a payout on its way, or another batch.
    const { underWay } = await shown(by);
    expect([approved, underWay, await watched(by)]).toEqual(
      approved === 'approved' ? ['approved', '7466', [[2, 'under_way']]] : ['changed', null, []],
    );
  });

  it('sends money neither to a country under sanctions nor to a bank there', async () => {
    const by = await earner();
    expect(await save(by, { country: 'IR' })).toBe('blocked_country');
    const minsk = bankDetailsSchema.parse({
      kind: 'iban',
      iban: 'BY13 NBRB 3600 9000 0000 2Z00 AB00',
    });
    expect(await save(by, { bank: minsk })).toBe('blocked_account');
    const havana = bankDetailsSchema.parse({
      kind: 'swift',
      bic: 'BFICCUHH',
      accountNumber: '1234567890',
    });
    expect(await save(by, { bank: havana })).toBe('blocked_account');
    expect(await versions(by)).toHaveLength(0);
  });

  it('sends no link to an address that our emails do not reach', async () => {
    const by = await payee();
    await stopEmails(by);
    expect(await save(by, { bank: by.german })).toBe('email_stopped');
    expect(await versions(by)).toHaveLength(1);
  });

  it('takes the same details once more after the bank sent a payout back', async () => {
    const by = await earner();
    const messageId = await giveAndConfirm(by);
    await db.sql`UPDATE payout_profiles SET needs_update_at = ${now} WHERE creator_id = ${by.creatorId}`;
    expect((await shown(by)).current).toMatchObject({ state: 'returned', onHold: false });
    // The link that they used says so too, and not that all is well.
    expect((await link(messageId, by))?.state).toBe('refused');
    expect(await confirm(messageId, by)).toBe('refused');
    const reason = 'The bank says that it is in another name';
    await holdPayouts(app, { creatorId: by.creatorId, founderId, reason, now });
    // Both stand: what the bank said, and that we hold the payouts.
    expect((await shown(by)).current).toMatchObject({ state: 'returned', onHold: true });
    await decide((await holdsOf(by))[0]?.id, 'end', 'She sent us a statement');
    await confirm(await change(by, by.swedish), by);
    expect((await shown(by)).current).toMatchObject({ state: 'ready', ending: '7466' });
  });

  it('says where a payout goes that is on its way already, and shows it to the founders', async () => {
    const by = await payee();
    now = new Date('2027-06-02T08:00:00Z');
    const batch = await draft();
    const mine = (one: typeof batch | null) =>
      one?.payouts.find(({ creatorId }) => creatorId === by.creatorId);
    expect(mine(batch)).toMatchObject({ newDetails: false, olderDetails: false });
    expect(await approve(batch)).toBe('approved');
    expect((await shown(by)).underWay).toBeNull();

    // Another name for the same account is nothing to warn of: the money arrives where it should.
    jobs = [];
    expect(await save(by, { name: 'Maya Lindh' })).toBe('link_sent');
    expect(await link(jobs[0] ?? '', by)).toMatchObject({ sameAccount: true, underWay: null });
    await confirm(jobs[0] ?? '', by);
    expect((await shown(by)).underWay).toBeNull();
    expect((await notices(by)).at(-1)?.body).toBe('Since 2027-06-02.');
    expect(await watched(by)).toEqual([]);

    const messageId = await change(by);
    // Before they confirm: it is the account that counts now, and will be the older one.
    const said = [(await shown(by)).underWay, (await link(messageId, by))?.underWay];
    expect(said).toEqual([null, '7466']);
    now = new Date(now.getTime() + 60_000);
    await confirm(messageId, by);
    expect((await shown(by)).underWay).toBe('7466');
    expect((await notices(by)).at(-1)?.body).toBe('Since 2027-06-02. One on its way.');

    expect(mine(await payoutBatch(app, batch.id, now))).toMatchObject({
      ...{ olderDetails: true, status: 'included' },
    });
    expect(await watched(by)).toEqual([[3, 'under_way']]);
    const [profile] = await db.sql<{ id: string }[]>`
      SELECT id FROM payout_profiles WHERE creator_id = ${by.creatorId} AND version = 3
    `;
    const sections = await read('new_details', `payout_profile:${profile?.id}`);
    expect(sections.find(({ heading }) => heading.startsWith('A payout goes'))?.rows).toEqual([
      { label: 'Amount', value: { cents: 3000 } },
      { label: 'Batch', value: { code: '2027-06' } },
    ]);
  });

  it('compares them with those of who invited them, as they are saved (P33)', async () => {
    const found = async (by: Streamer) => {
      const [row] = await db.sql`
        SELECT result, matches FROM referral_checks WHERE referred_creator_id = ${by.creatorId}
        ORDER BY created_at DESC LIMIT 1
      `;
      return row;
    };
    const inviter = withAccounts(await book.streamer());
    const invited = await earner(inviter);
    // What an inviter has from one streamer alone shows with the month's batch.
    await draft();
    expect(await save(invited, { name: 'Sam Tan' })).toBe('first_link_sent');
    expect(await found(invited)).toBeUndefined();
    expect(await save(inviter, { bank: invited.swedish })).toBe('first_link_sent');
    expect(await found(invited)).toEqual({ result: 'hard', matches: ['bank_account'] });

    // One account in two ways, with its branch in front of it and without: a founder looks at it.
    const one = withAccounts(await book.streamer());
    const second = await earner(one);
    const at = (accountNumber: string) =>
      bankDetailsSchema.parse({ kind: 'swift', bic: 'NATAAU3303M', accountNumber });
    await save(second, { name: 'Sam Tan', bank: at('082-902 4567 890') });
    await save(one, { bank: at('4567890') });
    expect(await found(second)).toEqual({ result: 'soft', matches: ['bank_account_alike'] });
  });

  describe('one account of several streamers (13)', () => {
    it('has a founder look at each after the first, and holds nothing', async () => {
      const [by, other] = [await payee(), await earner()];
      await giveAndConfirm(other, { bank: by.swedish });
      expect([await watched(by), await watched(other)]).toEqual([[], [[1, 'shared_account']]]);
      const [item] = await about('new_details', other);
      expect(item?.urgent).toBe(true);
      expect([await drafted(by), await drafted(other)]).toEqual([3000n, 3000n]);
      expect(await notices(other)).toHaveLength(0);
      expect((await payeeToCheck(app, other.creatorId))?.sharedWith).toEqual([
        by.code.toLowerCase(),
      ]);

      // By a change as well.
      await decide(item?.id, 'own', 'Sisters, and both told us so');
      now = daysOn(1);
      await confirm(await change(other), other);
      expect(await watched(other)).toEqual([]);
      now = daysOn(2);
      await confirm(await change(other, by.swedish), other);
      expect(await watched(other)).toEqual([[3, 'shared_account']]);
    });

    it('also when two give it at the same moment', async () => {
      const [a, b] = [await earner(), await earner()];
      await Promise.all([save(a), save(b, { bank: a.swedish })]);
      expect([...(await watched(a)), ...(await watched(b))]).toEqual([[1, 'shared_account']]);
    });
  });

  describe('after something that a thief has to do first (16.9)', () => {
    it('holds the first details for 7 days as well, tells them, and has a founder look', async () => {
      const by = await earner();
      await signedInBy(by, 'google', daysOn(-1));
      expect(await save(by)).toBe('first_link_sent');
      expect(await about('new_details', by)).toMatchObject([
        {
          ...{ version: 1, urgent: true },
          evidence: {
            reasons: [{ why: 'new_sign_in', at: daysOn(-1).toISOString(), provider: 'google' }],
          },
        },
      ]);
      // A thief who has the mailbox as well opens the link at once.
      await confirm(jobs[0] ?? '', by);
      expect(await watched(by)).toEqual([[1, 'new_sign_in']]);
      expect(await payable(by)).toBe(0n);
      expect((await shown(by)).current).toEqual({
        ...{ ...SHOWN, state: 'ready', onHold: false },
        ...{ heldUntil: daysOn(7), countsFrom: null },
      });
      expect(await notices(by)).toMatchObject([{ body: 'Since 2027-03-01. First.' }]);
      expect((await audited(by)).at(-1)?.after).toMatchObject({ watched: ['new_sign_in'] });

      now = daysOn(7);
      await settlePayoutDetails(app, now);
      expect(await payable(by)).toBe(3000n);
    });

    it('knows an account that could sign in before there was a streamer’s account', async () => {
      const email = 'player.first@stream.test';
      await db.sql`INSERT INTO users (email, email_normalized) VALUES (${email}, ${email})`;
      const google = {
        ...({ provider: 'google', subject: 'g-before', email, scopes: [], channel: null } as const),
        ...{ lead: null, inviterId: null, signupsOpen: true, now: daysOn(-20) },
      };
      expect(await signInKnown(app, google)).not.toBeNull();
      const joined = await signInCreator(app, {
        ...{ ...google, provider: 'twitch', subject: 't-after', now: daysOn(-10) },
        channel: {
          ...{ platform: 'twitch', platformChannelId: 't-after', name: 'playerfirst' },
          displayName: 'PlayerFirst',
        },
      });
      expect(joined).toMatchObject({ newCreator: true });
      const by = withAccounts({ ...joined, code: joined.code ?? '' });
      await book.enoughSales(by, 1000n);
      // It is their account that it opens, and it has the mailbox too.
      expect(await signInCreator(app, { ...google, now })).toMatchObject({
        ...{ creatorId: by.creatorId, newIdentity: false },
      });
      await giveAndConfirm(by);
      expect(await watched(by)).toEqual([[1, 'new_sign_in']]);
      expect([await payable(by), await drafted(by)]).toEqual([0n, null]);
      now = daysOn(7);
      await settlePayoutDetails(app, now);
      expect(await payable(by)).toBe(3000n);
    });

    it('sees what happens between the first details and their link', async () => {
      const by = await earner();
      await save(by);
      expect(await watched(by)).toEqual([]);
      // With the Twitch account alone: close it, and come back with a mailbox of their own.
      await cameBack(by, daysOn(1));
      await happened(`user:${by.userId}`, 'user.email_change', daysOn(2));
      now = daysOn(3);
      await confirm(jobs[0] ?? '', by);
      expect(await watched(by)).toEqual([[1, 'new_address', 'came_back']]);
      expect(await payable(by)).toBe(0n);
    });

    it('forgets nothing rare, however long somebody waits before the first details', async () => {
      const [patient, both, ours] = [await earner(), await earner(), await earner()];
      await cameBack(patient, daysOn(-200));
      await signedInBy(both, 'google', daysOn(-31));
      await happened(`creator:${ours.creatorId}`, 'creator.sign_in_change', daysOn(-90));
      for (const by of [patient, both, ours]) await giveAndConfirm(by);
      expect(await watched(patient)).toEqual([[1, 'came_back']]);
      // Of a second platform, which many add, their dashboard has told them for a month.
      expect(await watched(both)).toEqual([]);
      expect(await watched(ours)).toEqual([[1, 'we_changed']]);
      expect([await payable(patient), await payable(both)]).toEqual([0n, 3000n]);
    });

    it('has a founder look at each change, whatever else is open about them', async () => {
      const by = await payee();
      await confirm(await change(by), by);
      expect(await watched(by)).toEqual([]);

      await happened(`user:${by.userId}`, 'user.email_change', new Date(NOW.getTime() + HOUR));
      now = daysOn(3);
      await confirm(await change(by, by.swedish), by);
      now = daysOn(4);
      await confirm(await change(by), by);
      // One item each: the second is not lost behind the first.
      expect(await watched(by)).toEqual([
        [3, 'new_address'],
        [4, 'new_address'],
      ]);

      // After a month it is old, since there were details after it that a founder has seen.
      now = daysOn(31);
      await confirm(await change(by, by.swedish), by);
      expect(await watched(by)).toHaveLength(2);
    });

    it('counts an account that was closed and came back', async () => {
      const by = await payee();
      await cameBack(by, daysOn(-1));
      await confirm(await change(by), by);
      expect(await watched(by)).toEqual([[2, 'came_back']]);
    });

    it('is held by a founder until they know whose details these are', async () => {
      const by = await payee();
      await signedInBy(by, 'twitch', now);
      await confirm(await change(by), by);
      const [item] = await about('new_details', by);
      await decide(item?.id, 'hold', 'Another name than before');
      now = daysOn(8);
      await settlePayoutDetails(app, now);
      // The 7 days are over, and this hold is not.
      expect(await payable(by)).toBe(0n);
      expect((await shown(by)).current).toMatchObject({ state: 'held', onHold: true });

      const [held] = await holdsOf(by);
      expect(held).toMatchObject({ reason: 'details_check', urgent: false });
      await decide(held?.id, 'end', 'She told us on Twitch that it was her');
      expect(await payable(by)).toBe(3000n);
      expect((await shown(by)).current?.state).toBe('ready');
    });

    it('and by a founder from their page, when the streamer has told us', async () => {
      const by = await payee();
      const reason = 'He says on his stream that this is not his account';
      const hold = () => holdPayouts(app, { creatorId: by.creatorId, founderId, reason, now });
      await hold();
      await expect(hold()).rejects.toMatchObject({ code: 'held_already' });
      expect(await payable(by)).toBe(0n);
      expect((await audited(by)).at(-1)).toEqual({
        action: 'creator.payouts_hold',
        after: { held: 'details_check' },
      });
      expect((await payeeToCheck(app, by.creatorId))?.held).toEqual([
        {
          ...{ reason: 'details_check', since: NOW, unreached: false },
          placed: [{ name: null, why: reason }],
        },
      ]);
      const [held] = await holdsOf(by);
      await decide(held?.id, 'end', 'He has given his own by now');
      expect(await payable(by)).toBe(3000n);
      // Free again, so it can be held again.
      now = daysOn(1);
      await hold();
      expect(await holdsOf(by)).toHaveLength(1);
    });
  });

  describe('a name on a sanctions list, or like one there (16.5)', () => {
    const listed = async () => {
      const by = await earner();
      await giveAndConfirm(by, { name: 'John Doe' });
      const [item] = await about('payee_check', by);
      return { by, item: item?.id, evidence: item?.evidence };
    };

    it('waits for a founder, who clears a namesake', async () => {
      const { by, item, evidence } = await listed();
      expect(evidence).toEqual({ listed: 'DOE, John Michael' });
      expect((await shown(by)).current?.state).toBe('checking');
      expect(await drafted(by)).toBeNull();
      await decide(item, 'clear');
      expect((await shown(by)).current?.state).toBe('ready');
      expect(await drafted(by)).toBe(3000n);
    });

    it('is held when a founder cannot rule it out, and they are told once', async () => {
      const { by, item } = await listed();
      await decide(item, 'hold', 'Same name and country, no birth date');
      expect(await payable(by)).toBe(0n);
      expect((await shown(by)).current?.state).toBe('held');
      const tell = () => tellHeldPayees(app, queue, { notice: heldNotice, requestId: 'r', now });
      await tell();
      expect(await tell()).toBe(0);
      expect(await notices(by)).toMatchObject([
        { subject: 'Your payouts are on hold: sanctions_match', body: 'Since 2027-03-01.' },
      ]);
    });

    it('ends only when a founder ends it, and then the name counts as checked', async () => {
      const { by, item } = await listed();
      await decide(item, 'hold', 'Same name and country, no birth date');
      const [held] = await holdsOf(by);
      const sections = await read('payee_hold', `sanctions_match:${by.creatorId}`);
      expect(sections.map(({ heading }) => heading)).toEqual([
        'The payee',
        'Their payouts are on hold',
      ]);
      expect(sections[1]?.rows).toContainEqual({
        ...{ label: 'A founder wrote', value: { text: 'Same name and country, no birth date' } },
      });
      await expect(decide(held?.id, 'end')).rejects.toThrow();
      await decide(held?.id, 'end', 'Born in 1998, the one on the list in 1951');
      expect(await payable(by)).toBe(3000n);
      expect((await shown(by)).current?.state).toBe('ready');
      expect(await holdsOf(by)).toEqual([]);
    });

    it('stays held under another name of theirs, also when a founder clears that one', async () => {
      const { by, item } = await listed();
      await decide(item, 'hold', 'Same name and country, no birth date');
      await giveAndConfirm(by, { name: 'Maya Lind' });
      now = daysOn(8);
      await settlePayoutDetails(app, now);
      // Not on the list, so nobody has to look at the name. The hold stands.
      expect((await versions(by)).at(-1)?.checkedAt).toEqual(NOW);
      expect(await payable(by)).toBe(0n);

      await giveAndConfirm(by, { name: 'Doe John' });
      now = daysOn(16);
      await settlePayoutDetails(app, now);
      const checks = await about('payee_check', by);
      expect(checks.map(({ version }) => version)).toEqual([3]);
      await decide(checks[0]?.id, 'clear');
      expect(await payable(by)).toBe(0n);
      expect((await shown(by)).current?.state).toBe('held');

      await decide((await holdsOf(by))[0]?.id, 'end', 'He sent his passport to support');
      expect(await payable(by)).toBe(3000n);
    });

    it('comes free whole when it was held under two names in a row', async () => {
      const { by, item } = await listed();
      await decide(item, 'hold', 'Same name and country, no birth date');
      await giveAndConfirm(by, { name: 'Michael Doe' });
      const [second] = await about('payee_check', by);
      now = daysOn(8);
      await decide(second?.id, 'hold', 'The same person as before');
      await settlePayoutDetails(app, now);
      // One item for both, in which a founder reads what each of them was held for.
      const items = await holdsOf(by);
      expect(items).toHaveLength(1);
      expect((await payeeToCheck(app, by.creatorId))?.held).toEqual([
        {
          ...{ reason: 'sanctions_match', since: NOW, unreached: false },
          placed: [
            { name: 'John Doe', why: 'Same name and country, no birth date' },
            { name: 'Michael Doe', why: 'The same person as before' },
          ],
        },
      ]);
      await decide(items[0]?.id, 'end', 'Another person: we have seen the passport');
      expect(await holdsOf(by)).toEqual([]);
      expect((await shown(by)).current?.state).toBe('ready');
      expect(await drafted(by)).toBe(3000n);
    });

    it('and a doubt about the account are two holds, each with an item of its own', async () => {
      const { by, item } = await listed();
      await decide(item, 'hold', 'Same name and country, no birth date');
      await holdPayouts(app, { creatorId: by.creatorId, founderId, reason: 'Not his', now });
      const [details, match] = await holdsOf(by);
      expect([details?.reason, match?.reason]).toEqual(['details_check', 'sanctions_match']);
      await decide(match?.id, 'end', 'Another person');
      expect(await payable(by)).toBe(0n);
      expect(await holdsOf(by)).toEqual([details]);
      await decide(details?.id, 'end', 'His own account');
      expect(await payable(by)).toBe(3000n);
    });

    it('keeps them unpaid under a new name while nobody has decided about the listed one', async () => {
      const before = await payeesToCheck(app);
      const { by, item } = await listed();
      await giveAndConfirm(by, { name: 'Maya Lind' });
      now = daysOn(8);
      await settlePayoutDetails(app, now);
      expect((await versions(by)).at(-1)?.checkedAt).toEqual(NOW);
      expect((await shown(by)).current?.state).toBe('checking');
      expect(await drafted(by)).toBeNull();
      expect(await payeesToCheck(app)).toBe(before + 1);
      await decide(item, 'clear');
      expect((await shown(by)).current?.state).toBe('ready');
      expect(await drafted(by)).toBe(3000n);
    });

    it('has a founder decide about each name by itself, and counts the streamers who wait', async () => {
      const before = await payeesToCheck(app);
      const { by, item } = await listed();
      await giveAndConfirm(by, { name: 'Michael Doe' });
      expect(await about('payee_check', by)).toHaveLength(2);
      expect(await payeesToCheck(app)).toBe(before + 1);
      // The older name is fine, which says nothing about the newer one.
      await decide(item, 'clear');
      expect((await shown(by)).current?.state).toBe('checking');
      expect((await versions(by)).map(({ checkedAt }) => checkedAt)).toEqual([NOW, null]);
    });

    it('is a founder’s to look up while there is no list, or none in their letters', async () => {
      const [by, other] = [await earner(), await earner()];
      await savePayoutDetails(
        app,
        queue,
        { keys, screener: listScreener([]) },
        {
          ...{ creatorId: by.creatorId, name: 'Maya Lind', country: 'SE', bank: by.swedish },
          ...{ requestId: 'r', now },
        },
      );
      expect((await about('payee_check', by))[0]?.evidence).toEqual({ listed: null });
      await confirm(jobs[0] ?? '', by);
      expect((await shown(by)).current?.state).toBe('checking');

      const before = await payeesToCheck(app);
      await save(other, { name: '田中 真夜' });
      expect((await about('payee_check', other))[0]?.evidence).toEqual({ listed: null });
      expect(await payeesToCheck(app)).toBe(before + 1);
      // Put in the letters of their passport, the name is checked, and the older one waits for nobody.
      await giveAndConfirm(other, { name: 'Maya Tanaka' });
      expect(await payeesToCheck(app)).toBe(before);
      expect((await shown(other)).current?.state).toBe('ready');
    });
  });
});
