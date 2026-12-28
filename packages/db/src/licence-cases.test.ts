import { randomUUID } from 'node:crypto';

import {
  BREACH_CLAUSES,
  generateKeyEntry,
  LICENCE_BREACHES,
  licenceMayEnd,
  mayPauseLicence,
  parseKeyring,
  type Keyring,
  type LicenceBreach,
} from '@sp/domain';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { approveActivation, startActivation } from './activation';
import { askAssistant } from './assistant';
import { closeAccount } from './closing';
import { DecisionRefused } from './decision-refused';
import { seedOrder, type OrderToSeed } from './fixtures';
import { forgetSupport } from './forgetting';
import {
  decideQueueItem,
  liveEvidence,
  openQueueItems,
  queueItemTitle,
  type QueueItem,
} from './founder-queue';
import { giveFreeCopies } from './free-copies';
import {
  endLicence,
  giveLicenceBack,
  giveUpLicence,
  keepLicence,
  openLicenceItems,
  pauseLicence,
  planLicenceEnd,
  type LicenceChange,
  type LicenceError,
} from './licence-cases';
import { mayGiveBack, personLicences } from './licence-record';
import type { TransactionalQueue } from './messages';
import { followOrder } from './order-state';
import { personOf } from './people';
import { personHistory } from './person-history';
import type { EvidenceSection } from './queue-kinds';
import { storeReply } from './replies';
import { sendSupportRequest, supportMessages } from './support';
import { supportMail } from './support-answers';
import type { SuppressionReason } from './suppressions';
import { asApp, atOnce, seedCreator, someoneWaits, useMigratedDatabase } from './test-helpers';

const NOW = new Date('2027-03-02T10:00:00Z');
const DAY_MS = 86_400_000;
const day = (n: number) => new Date(NOW.getTime() + n * DAY_MS);
/** Once the days are over that an email of `NOW` gives. */
const OVER = day(16);
const keyring = (): Keyring =>
  parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS');

/**
 * Ending the licence of a copy (Game Licence 14, Buyer Terms 18.4 to 18.8), as the app role: its owner
 * is told first and has 14 days, a founder decides each step, and nobody hears nothing.
 */
describe('ending a licence (Game Licence 14)', () => {
  const db = useMigratedDatabase();
  const sealing = keyring();
  let app: postgres.Sql;
  let ada = '';
  let sent: { name: string; priority: number }[] = [];
  const queue: TransactionalQueue = {
    send: async (name, _data, tx, priority = 0) => {
      await tx`SELECT 1`;
      sent.push({ name, priority });
      return randomUUID();
    },
  };

  beforeAll(async () => {
    app = postgres(db.url, {
      max: 8,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    ada = (await seedCreator(db.sql, 'ada_f')).userId;
    await db.sql`INSERT INTO founders (user_id) VALUES (${ada})`;
  });
  afterAll(() => app.end({ timeout: 5 }));
  beforeEach(() => {
    sent = [];
  });

  let people = 0;
  /** Somebody who bought a game, five days ago unless said. */
  const buyer = async (order: OrderToSeed = {}) => {
    people += 1;
    const email = `player-${people}@buyer.test`;
    const seeded = await seedOrder(db.sql, { buyer: { email }, at: day(-5), ...order });
    return { ...seeded, email, userId: seeded.buyerUserId, copy: seeded.entitlementId ?? '' };
  };
  type Buyer = Awaited<ReturnType<typeof buyer>>;
  const change = (copy: string, now: Date): LicenceChange => ({
    ...{ licenceId: copy, founderId: ada, reason: 'found his copies on a forum', now },
    ...{ signature: 'Ada', queue, sealing, requestId: 'req-1' },
  });
  const says = (subject: string) => () => ({ subject, body: `${subject}, and why.` });
  const plan = (
    { copy }: Pick<Buyer, 'copy'>,
    { breach = 'copies', pause = false, now = NOW }: Plan = {},
  ) =>
    planLicenceEnd(app, {
      ...change(copy, now),
      ...{ breach, pause },
      letter: ({ endsOn, bought, game }) => ({
        subject: `It ends: ${game}`,
        body: `On ${endsOn.toISOString()}. Bought: ${bought}.`,
      }),
    });
  interface Plan {
    breach?: LicenceBreach;
    pause?: boolean;
    now?: Date;
  }
  const licenceOf = async ({ userId, copy }: Pick<Buyer, 'userId' | 'copy'>) => {
    const found = (await personLicences(app, [userId])).find(({ id }) => id === copy);
    if (!found) throw new Error('no licence');
    return found;
  };
  const caseOf = async (who: Pick<Buyer, 'userId' | 'copy'>) => {
    const { case: about, thread } = await licenceOf(who);
    if (!about || !thread) throw new Error('no case');
    return { caseId: about.id, read: thread.messages, threadId: thread.id, about };
  };
  const end = async (who: Buyer, now = OVER) => {
    const { caseId, read } = await caseOf(who);
    const letter = says('It has ended');
    return endLicence(app, { ...change(who.copy, now), caseId, read, reasons: true, letter });
  };
  const keep = async (who: Buyer, now = day(3), why: 'fixed' | 'wrong' = 'fixed') => {
    const { caseId, read } = await caseOf(who);
    return keepLicence(app, {
      ...change(who.copy, now),
      ...{ caseId, read, why },
      letter: ({ paused, disputed }) => ({
        subject: 'You keep it',
        body: `Paused: ${paused}. Disputed: ${disputed}.`,
      }),
    });
  };
  const giveBack = async (who: Buyer, now = day(30), why: 'wrong' | 'asked' = 'wrong') =>
    giveLicenceBack(app, {
      ...change(who.copy, now),
      ...{ why, read: (await licenceOf(who)).thread?.messages ?? 0 },
      letter: ({ disputed }) => ({ subject: 'You have it back', body: `Disputed: ${disputed}.` }),
    });
  const giveUp = (who: Buyer, now = NOW) =>
    giveUpLicence(app, { ...change(who.copy, now), letter: says('You gave it up') });
  const refused = (code: LicenceError['code']) =>
    expect.objectContaining({ name: 'LicenceError', code });

  /** What was said in the newest conversation about a copy, the oldest first. */
  const said = async (who: Pick<Buyer, 'userId' | 'copy'>) => {
    const { threadId } = await caseOf(who);
    const { messages } = await supportMessages(app, sealing, threadId, 50);
    return messages.map(({ author, words }) => [author, words?.subject ?? '', words?.text ?? '']);
  };
  /** The emails that went out to somebody. */
  const emails = (userId: string) => db.sql<{ recipient: string; kind: string }[]>`
    SELECT m.recipient, m.kind FROM messages m
    JOIN support_messages s ON s.id = m.support_message_id
    JOIN support_threads t ON t.id = s.thread_id
    WHERE t.buyer_user_id = ${userId} ORDER BY m.created_at, m.id
  `;
  const audit = (copy: string) => db.sql<
    { action: string; reason: string; before: unknown; after: Record<string, unknown> }[]
  >`
    SELECT action, reason, before, after FROM audit_log
    WHERE entity = ${`entitlement:${copy}`} AND action LIKE 'licence.%' ORDER BY at, id
  `;
  const itemsAbout = async (part: string) =>
    (await openQueueItems(app)).items.filter(({ subject }) => subject.endsWith(part));
  const only = (items: QueueItem[]): QueueItem => {
    const [item, ...more] = items;
    if (!item || more.length > 0) throw new Error(`${items.length} items`);
    return item;
  };
  const evidence = async (item: QueueItem) =>
    (await liveEvidence({ sql: app, sealing }, item)).map(plain);
  const plain = ({ heading, text, rows }: EvidenceSection) => ({
    heading,
    text,
    rows: Object.fromEntries((rows ?? []).map(({ label, value }) => [label, value])),
  });
  /** Why nothing reaches somebody by email. */
  const stopMail = ({ email }: Buyer, reason: SuppressionReason) => db.sql`
    INSERT INTO suppressions (email_normalized, reason, source) VALUES (${email}, ${reason}, 'test')
  `;
  /** What the send job does with an email of ours that may not go out: the last one, or the one so named. */
  const givenUp = async (who: Buyer, reason: SuppressionReason, subject = '') => {
    const { threadId } = await caseOf(who);
    const { messages } = await supportMessages(app, sealing, threadId, 50);
    const id = messages.findLast(({ words }) => words?.subject?.startsWith(subject))?.id ?? '';
    const cancelled = await db.sql`
      UPDATE messages SET cancelled_at = ${day(3)}, cancel_reason = ${reason}
      WHERE support_message_id = ${id}
    `;
    expect(cancelled.count).toBe(1);
  };
  /** What somebody sends on the form, about no game at all. */
  const form = async ({ userId }: Buyer, text: string, at: Date) => {
    const result = await sendSupportRequest(
      app,
      sealing,
      {
        ...{ userId, topic: 'other', about: null, text, withDetails: false, key: randomUUID() },
      },
      at,
    );
    if (result.status !== 'sent') throw new Error(result.status);
    return result;
  };
  /** An answer to our email, by its reference, or an email with another subject. */
  const writes = async (who: Buyer, text: string, at: Date, subject?: string) => {
    const [thread] = await db.sql<{ reference: string }[]>`
      SELECT reference FROM support_threads WHERE buyer_user_id = ${who.userId}
      ORDER BY created_at DESC, id DESC LIMIT 1
    `;
    return storeReply(
      app,
      { queue, sealing },
      {
        ...{ providerMessageId: `test:${randomUUID()}`, sender: who.email, senderCheck: 'pass' },
        words: {
          ...{ subject: subject ?? `Re: It ends (#${thread?.reference ?? ''})`, text },
          ...{ whole: false, attachments: 0, quotedFor: [] },
        },
        ...{ automatic: null, receivedAt: at },
      },
      { requestId: 'req-2', now: at },
    );
  };

  describe('telling somebody that their licence will end (14.2)', () => {
    it('writes to them, names the day, and changes nothing else', async () => {
      const who = await buyer();
      await plan(who, { breach: 'bypass' });
      const licence = await licenceOf(who);
      expect(licence).toMatchObject({ status: 'active', stopped: null, endedAt: null });
      expect(licence.case).toMatchObject({
        ...{ breach: 'bypass', openedAt: NOW, pausedAt: null, undelivered: false, ended: null },
        openedBy: 'ada_f@example.com',
      });
      // At least 14 days, whatever the clocks where they live say.
      const endsOn = licence.case?.endsOn ?? NOW;
      expect(endsOn.getTime() - NOW.getTime()).toBeGreaterThanOrEqual(14 * DAY_MS);
      expect(await said(who)).toEqual([
        [
          'founder',
          expect.stringMatching(/^It ends: .+ \(#[0-9A-Z]{6}\)$/),
          `On ${endsOn.toISOString()}. Bought: true.`,
        ],
      ]);
      expect(await emails(who.userId)).toEqual([{ recipient: who.email, kind: 'service' }]);
      const [mail] = await db.sql<{ id: string }[]>`
        SELECT support_message_id AS id FROM messages WHERE recipient = ${who.email}
      `;
      expect(await supportMail(app, sealing, mail?.id ?? '')).toMatchObject({
        ...{ signature: 'Ada', answers: null, notice: true },
      });
      // Somebody waits for it: it does not stand behind a wave.
      expect(sent).toEqual([{ name: 'message-send', priority: 1 }]);
      // Nobody has to answer it but they, so the founders' queue is empty.
      expect(await itemsAbout(licence.thread?.id ?? '-')).toEqual([]);
      const [row] = await audit(who.copy);
      expect(row).toMatchObject({
        ...{ action: 'licence.plan_end', reason: 'found his copies on a forum' },
        before: { status: 'active', stopped: null },
        after: { status: 'active', breach: 'bypass', case: licence.case?.id },
      });
      // No address and none of what was written: the log is kept for good.
      expect(JSON.stringify(row)).not.toContain('@buyer.test');
      expect(JSON.stringify(row)).not.toContain('Bought');
    });

    it('pauses the copy at once only where waiting would do serious harm (14.4)', async () => {
      for (const breach of LICENCE_BREACHES) {
        const who = await buyer();
        if (mayPauseLicence(breach)) {
          await plan(who, { breach, pause: true });
          const licence = await licenceOf(who);
          expect(licence).toMatchObject({ status: 'suspended', stopped: 'paused' });
          expect(licence.case?.pausedAt).toEqual(NOW);
        } else {
          await expect(plan(who, { breach, pause: true })).rejects.toEqual(
            refused('may_not_pause'),
          );
          expect(await licenceOf(who)).toMatchObject({ status: 'active', case: null });
          expect(await emails(who.userId)).toEqual([]);
        }
      }
    });

    it('has one case at a time for a copy, and none for a copy that is gone', async () => {
      const who = await buyer();
      await plan(who);
      await expect(plan(who)).rejects.toEqual(refused('changed'));
      const gone = await buyer({ status: 'refunded' });
      await expect(plan(gone)).rejects.toEqual(refused('changed'));
      await expect(plan({ copy: randomUUID() })).rejects.toEqual(refused('not_found'));
      await expect(plan({ copy: 'x' })).rejects.toEqual(refused('not_found'));
      expect(await emails(gone.userId)).toEqual([]);
    });

    it('is refused where no email reaches them, so that nobody loses a game unheard', async () => {
      const who = await buyer();
      await stopMail(who, 'bounce');
      for (const breach of LICENCE_BREACHES) {
        const why = await plan(who, { breach }).catch((error: unknown) => error);
        expect(why).toBeInstanceOf(DecisionRefused);
        expect(String(why)).toContain('A licence ends only after an email that reached them.');
        expect(String(why).includes('you can still pause the copy')).toBe(mayPauseLicence(breach));
      }
      expect(await licenceOf(who)).toMatchObject({
        ...{ status: 'active', case: null, thread: null, mailStopped: 'bounce' },
      });
      // Whoever has turned our mail off still hears about their own purchase.
      const off = await buyer();
      await stopMail(off, 'unsubscribe');
      await plan(off);
      expect(await emails(off.userId)).toHaveLength(1);
      expect((await licenceOf(off)).mailStopped).toBeNull();
    });

    it('is no reason to let somebody go on: the copy is paused at once all the same (14.4)', async () => {
      // Whoever hands out copies reports our receipt as spam, and no email reaches them any more.
      const who = await buyer();
      await stopMail(who, 'complaint');
      await plan(who, { pause: true });
      expect(await licenceOf(who)).toMatchObject({ status: 'suspended', stopped: 'paused' });
      // What we would have sent is on record in the conversation, and the job gives the email up.
      expect(await said(who)).toEqual([
        ['founder', expect.stringMatching(/^It ends: /), expect.stringContaining('Bought: true.')],
      ]);
      expect(sent).toHaveLength(1);
      await givenUp(who, 'complaint');
      expect((await caseOf(who)).about.undelivered).toBe(true);
      // It has told them nothing, so the licence does not end by it.
      await expect(end(who)).rejects.toEqual(refused('not_told'));
      await keep(who, day(20), 'wrong');
      expect(await licenceOf(who)).toMatchObject({ status: 'active', stopped: null });
    });

    it('two founders at once: one case and one email', async () => {
      const who = await buyer();
      const caught = (planned: Promise<void>) => planned.then(() => null).catch((e: unknown) => e);
      const results = await atOnce(
        db.sql,
        (tx) => tx`SELECT 1 FROM users WHERE id = ${who.userId} FOR UPDATE`,
        [() => caught(plan(who)), () => caught(plan(who, { breach: 'bypass' }))],
      );
      expect(results.filter((result) => result === null)).toHaveLength(1);
      expect(results).toContainEqual(refused('changed'));
      expect(await emails(who.userId)).toHaveLength(1);
    });
  });

  describe('until the day', () => {
    it('is not ended before their days are over, and never by itself', async () => {
      const who = await buyer();
      await plan(who);
      const { about } = await caseOf(who);
      const over = licenceMayEnd(about.endsOn);
      await expect(end(who, new Date(over.getTime() - 1))).rejects.toEqual(refused('too_early'));
      await openLicenceItems(app, new Date(over.getTime() - 1));
      expect(await itemsAbout(about.id)).toEqual([]);
      await openLicenceItems(app, day(300));
      expect(await itemsAbout(about.id)).toHaveLength(1);
      expect(await licenceOf(who)).toMatchObject({ status: 'active' });
      await end(who, over);
      expect(await licenceOf(who)).toMatchObject({
        ...{ status: 'revoked', stopped: 'ended', endedAt: over },
        case: { ended: { at: over, outcome: 'ended' } },
      });
    });

    it('goes on for whoever has been told, though they stop our mail then', async () => {
      const who = await buyer();
      await plan(who);
      await stopMail(who, 'complaint');
      const { caseId } = await caseOf(who);
      await pauseLicence(app, { ...change(who.copy, day(2)), caseId, letter: says('Paused') });
      expect(await licenceOf(who)).toMatchObject({ status: 'suspended', stopped: 'paused' });
      await givenUp(who, 'complaint', 'Paused');
      // The first email reached them, and that is the one that counts.
      expect((await caseOf(who)).about.undelivered).toBe(false);
      await end(who);
      expect(await licenceOf(who)).toMatchObject({ status: 'revoked', stopped: 'ended' });
      // Nor does it keep us from putting right what we got wrong, or from what they ask for.
      await giveBack(who);
      await giveUp(who, day(31));
      expect((await said(who)).map(([, subject = '']) => subject.replace(/ \(#.+$/, ''))).toEqual([
        'You gave it up',
      ]);
      expect(await licenceOf(who)).toMatchObject({ status: 'revoked' });
    });

    it('can be paused later, once, with an email of its own', async () => {
      const who = await buyer();
      await plan(who, { breach: 'attack' });
      const { caseId } = await caseOf(who);
      const pause = (now = day(2)) =>
        pauseLicence(app, {
          ...change(who.copy, now),
          caseId,
          letter: ({ toldAt }) => ({ subject: 'Paused', body: toldAt.toISOString() }),
        });
      await pause();
      expect(await licenceOf(who)).toMatchObject({
        ...{ status: 'suspended', stopped: 'paused' },
        case: { pausedAt: day(2) },
      });
      expect((await said(who)).at(-1)).toEqual([
        'founder',
        expect.stringMatching(/^Paused \(#/),
        NOW.toISOString(),
      ]);
      await expect(pause(day(3))).rejects.toEqual(refused('changed'));

      const other = await buyer();
      await plan(other, { breach: 'repeated' });
      const about = await caseOf(other);
      await expect(
        pauseLicence(app, {
          ...{ ...change(other.copy, day(1)), caseId: about.caseId, letter: says('Paused') },
        }),
      ).rejects.toEqual(refused('may_not_pause'));
    });

    it('comes to the founders once the days are over, and every week after that', async () => {
      const who = await buyer({ game: 'horror' });
      await plan(who);
      const { caseId } = await caseOf(who);
      expect(await openLicenceItems(app, OVER)).toBeGreaterThan(0);
      expect(await openLicenceItems(app, OVER)).toBe(0);
      const item = only(await itemsAbout(caseId));
      expect(queueItemTitle(item)).toMatch(/^Time to decide about a licence, /);
      const [seen] = await evidence(item);
      expect(seen?.rows).toMatchObject({
        Player: { person: who.userId, text: who.email },
        'We wrote to them': { at: NOW.toISOString() },
      });
      await decideQueueItem(app, item.id, {
        ...{ founderId: ada, decision: 'looked', now: OVER },
      });
      expect(await licenceOf(who)).toMatchObject({ status: 'active' });
      await openLicenceItems(app, new Date(OVER.getTime() + 6.9 * DAY_MS));
      expect(await itemsAbout(caseId)).toEqual([]);
      await openLicenceItems(app, new Date(OVER.getTime() + 7 * DAY_MS));
      expect(await itemsAbout(caseId)).toHaveLength(1);
      // Whatever is decided on their page settles it.
      await keep(who, day(24));
      expect(await itemsAbout(caseId)).toEqual([]);
    });

    it('a second run of the job waits for nobody, not even for a founder who is deciding', async () => {
      const who = await buyer();
      await plan(who);
      const { caseId } = await caseOf(who);
      await openLicenceItems(app, OVER);
      const item = only(await itemsAbout(caseId));
      await db.sql.begin(async (tx) => {
        await tx`SELECT FROM founder_queue_items WHERE id = ${item.id} FOR UPDATE`;
        await openLicenceItems(app, day(40));
        await tx`SELECT FROM licence_cases WHERE id = ${caseId} FOR UPDATE`;
        await openLicenceItems(app, day(40));
      });
      expect(await itemsAbout(caseId)).toHaveLength(1);
    });
  });

  describe('what they answer (14.3)', () => {
    it('comes into the same conversation, before a founder, with the case beside it', async () => {
      const who = await buyer();
      await plan(who, { breach: 'fraud', pause: true });
      expect(await writes(who, 'It was my card.', day(2))).toMatchObject({ status: 'support' });
      const { threadId, caseId } = await caseOf(who);
      const item = only(await itemsAbout(threadId));
      expect(item.kind).toBe('support');
      expect(queueItemTitle(item)).toMatch(/^Wrote again: About their licence, /);
      const sections = await evidence(item);
      expect(sections[0]).toMatchObject({ heading: 'What they wrote', text: 'It was my card.' });
      expect(sections.find(({ heading }) => heading === 'Who wrote it')?.rows.Address).toEqual({
        person: who.userId,
        text: who.email,
      });
      const about = sections.find(({ heading }) => heading === 'Their licence');
      expect(about?.text).toContain('within 14 days');
      expect(about?.rows).toMatchObject({
        Clause: { text: BREACH_CLAUSES.fraud },
        Paused: { at: NOW.toISOString() },
      });

      // The decision on their page is the answer: both items are done, and nobody waits.
      await keep(who, day(3), 'wrong');
      expect(await itemsAbout(threadId)).toEqual([]);
      expect(await itemsAbout(caseId)).toEqual([]);
      expect(await licenceOf(who)).toMatchObject({
        ...{ status: 'active', stopped: null, endedAt: null },
        ...{ case: { ended: { outcome: 'kept' } }, thread: { waitingSince: null, messages: 3 } },
      });
      expect((await said(who)).at(-1)?.[2]).toBe('Paused: true. Disputed: false.');
      const [settled] = await db.sql<{ resolution: string; by: string }[]>`
        SELECT resolution, resolved_by AS by FROM founder_queue_items WHERE id = ${item.id}
      `;
      expect(settled).toEqual({ resolution: 'settled', by: ada });
    });

    it('nobody makes that decision from the queue', async () => {
      const who = await buyer();
      await plan(who);
      await writes(who, 'You are wrong.', day(1));
      const { threadId } = await caseOf(who);
      const item = only(await itemsAbout(threadId));
      await expect(
        decideQueueItem(app, item.id, { founderId: ada, decision: 'settled', now: day(2) }),
      ).rejects.toMatchObject({ code: 'unknown_decision' });
    });

    it('is read before anything is decided', async () => {
      const who = await buyer();
      await plan(who);
      const { caseId, read } = await caseOf(who);
      await writes(who, 'I took them down.', day(2));
      const old = { ...change(who.copy, OVER), caseId, read };
      const letter = says('Ended');
      await expect(endLicence(app, { ...old, reasons: true, letter })).rejects.toEqual(
        refused('more_to_read'),
      );
      await expect(
        keepLicence(app, { ...old, why: 'fixed', letter: says('Kept') }),
      ).rejects.toEqual(refused('more_to_read'));
      expect(await licenceOf(who)).toMatchObject({ status: 'active', case: { ended: null } });
      expect(await emails(who.userId)).toHaveLength(1);
      // Whoever has written gets our reasons (14.3).
      const all = { ...old, read: (await caseOf(who)).read, letter };
      await expect(endLicence(app, { ...all, reasons: false })).rejects.toEqual(
        refused('reasons_needed'),
      );
      await end(who);
      expect(await licenceOf(who)).toMatchObject({ status: 'revoked' });
    });

    it('counts wherever they write: on the form that our email names, about whatever they pick', async () => {
      const who = await buyer({ game: 'horror' });
      await plan(who);
      const { threadId } = await form(who, 'I never handed out a copy.', day(3));
      await openLicenceItems(app, OVER);
      const { caseId, about } = await caseOf(who);
      const objection = only(await itemsAbout(threadId));
      expect(about.elsewhere).toEqual({
        ...{ messages: 1, waitingSince: day(3), itemId: objection.id },
      });

      // Each of the two items says so of the other.
      const [seen] = await evidence(only(await itemsAbout(caseId)));
      expect(seen?.text).toContain('Read that first');
      expect(seen?.rows['They wrote since']).toEqual({
        text: '1 message, in another conversation',
      });
      const beside = (await evidence(objection)).filter(({ heading }) =>
        heading.includes('licence'),
      );
      expect(beside).toEqual([
        {
          heading: 'We plan to end a licence of theirs',
          text: expect.stringContaining('within 14 days'),
          rows: expect.objectContaining({
            Game: { text: 'Horror game' },
            Clause: { text: BREACH_CLAUSES.copies },
            'Our email named': { at: about.endsOn.toISOString() },
          }),
        },
      ]);

      await expect(end(who)).rejects.toEqual(refused('waits_elsewhere'));
      expect(await licenceOf(who)).toMatchObject({ status: 'active', case: { ended: null } });
      // It may be kept, and a copy may be paused: neither has to wait for an answer.
      const other = await buyer();
      await plan(other);
      await form(other, 'It was me, sorry. It is down.', day(1));
      await keep(other);
      expect(await licenceOf(other)).toMatchObject({ case: { ended: { outcome: 'kept' } } });

      // Once a founder has dealt with it, it is still something they said: they get our reasons.
      await decideQueueItem(app, objection.id, {
        ...{ founderId: ada, decision: 'close', now: OVER },
      });
      const { read } = await caseOf(who);
      const now = { ...change(who.copy, OVER), caseId, read, letter: says('It has ended') };
      await expect(endLicence(app, { ...now, reasons: false })).rejects.toEqual(
        refused('reasons_needed'),
      );
      await endLicence(app, { ...now, reasons: true });
      expect(await licenceOf(who)).toMatchObject({ status: 'revoked' });
    });

    it('counts by email without its number too, also from a streamer', async () => {
      const bought = await buyer();
      const { userId } = await seedCreator(db.sql, 'flo_plays');
      const [copy] = await db.sql<{ id: string }[]>`
        INSERT INTO entitlements (user_id, game_id, kind)
        SELECT ${userId}, id, 'review' FROM games WHERE slug = 'cozy' RETURNING id
      `;
      const given = { ...bought, userId, copy: copy?.id ?? '', email: 'flo_plays@example.com' };
      for (const who of [bought, given]) {
        await plan(who);
        expect(await writes(who, 'I never did that.', day(4), 'Your email')).toMatchObject({
          status: 'support',
        });
        expect((await caseOf(who)).about.elsewhere).toMatchObject({ messages: 1 });
        await expect(end(who)).rejects.toEqual(refused('waits_elsewhere'));
        await keep(who, OVER, 'wrong');
      }
      // With no case any more, a streamer's mail is a reply like before.
      expect(await writes(given, 'Thanks!', day(20), 'Your email')).toMatchObject({
        ...{ status: 'stored', from: 'creator' },
      });
    });

    it('leaves out what came before our email, and what only the assistant was asked', async () => {
      const who = await buyer();
      const before = await form(who, 'It stops at the menu.', day(-1));
      await plan(who);
      const asked = await askAssistant(
        app,
        sealing,
        { userId: who.userId, threadId: null, key: randomUUID(), text: 'Why does it end?' },
        day(1),
      );
      expect(asked.status).toBe('ask');
      expect((await caseOf(who)).about.elsewhere).toEqual({
        ...{ messages: 0, waitingSince: null, itemId: null },
      });
      expect(only(await itemsAbout(before.threadId))).toBeDefined();
      await end(who);
      expect(await licenceOf(who)).toMatchObject({ status: 'revoked' });
    });

    it('a form that is sent as a founder decides is seen first', async () => {
      const who = await buyer();
      await plan(who);
      let objection: Promise<unknown> = Promise.resolve();
      let decision: Promise<unknown> = Promise.resolve();
      await db.sql.begin(async (tx) => {
        await tx`SELECT FROM users WHERE id = ${who.userId} FOR UPDATE`;
        objection = form(who, 'Wait!', day(15));
        await someoneWaits(db.sql);
        decision = end(who).catch((error: unknown) => error);
        await someoneWaits(db.sql, 2);
      });
      await objection;
      expect(await decision).toEqual(refused('waits_elsewhere'));
    });

    it('takes turns with a decision: whichever is second sees the first', async () => {
      const who = await buyer();
      await plan(who);
      const { threadId } = await caseOf(who);
      let answer: Promise<unknown> = Promise.resolve();
      let decision: Promise<unknown> = Promise.resolve();
      await db.sql.begin(async (tx) => {
        await tx`SELECT FROM support_threads WHERE id = ${threadId} FOR UPDATE`;
        answer = writes(who, 'Wait!', day(15));
        await someoneWaits(db.sql);
        decision = end(who).catch((error: unknown) => error);
        await someoneWaits(db.sql, 2);
      });
      await answer;
      expect(await decision).toEqual(refused('more_to_read'));
    });
  });

  describe('ending it', () => {
    it('ends it on every device, and tells them why', async () => {
      const who = await buyer();
      await plan(who);
      await end(who);
      expect((await said(who)).at(-1)).toEqual([
        'founder',
        expect.stringMatching(/^It has ended \(#/),
        'It has ended, and why.',
      ]);
      const rows = await audit(who.copy);
      expect(rows.map(({ action }) => action)).toEqual(['licence.plan_end', 'licence.end']);
      expect(rows[1]).toMatchObject({
        before: { status: 'active', stopped: null },
        after: { status: 'revoked', stopped: 'ended' },
      });
      // A case that has ended stays as it was decided.
      const { caseId, read } = await caseOf(who);
      const again = { ...change(who.copy, OVER), caseId, read };
      const letter = says('Ended');
      await expect(endLicence(app, { ...again, reasons: true, letter })).rejects.toEqual(
        refused('changed'),
      );
      await expect(
        app`UPDATE licence_cases SET outcome = 'kept' WHERE id = ${caseId}`,
      ).rejects.toThrow('what was decided about a licence stays as it was');
    });

    it('is refused while our email never reached them, unless they have answered it', async () => {
      const who = await buyer();
      await plan(who);
      await db.sql`
        UPDATE messages SET provider_id = ${`re_${who.copy}`}, sent_at = ${NOW}
        WHERE support_message_id IN (
          SELECT s.id FROM support_messages s JOIN support_threads t ON t.id = s.thread_id
          WHERE t.buyer_user_id = ${who.userId})
      `;
      await db.sql`
        INSERT INTO email_harm (provider_id, reason, at) VALUES (${`re_${who.copy}`}, 'bounce', ${NOW})
      `;
      expect((await caseOf(who)).about.undelivered).toBe(true);
      await expect(end(who)).rejects.toEqual(refused('not_told'));
      await writes(who, 'I read it after all.', day(3));
      await end(who);
      expect(await licenceOf(who)).toMatchObject({ status: 'revoked' });
    });

    it('stays ended whatever becomes of the money of its order', async () => {
      const who = await buyer();
      await plan(who);
      await end(who);
      await app.begin((tx) => followOrder(tx, who.orderId, day(20)));
      expect(await licenceOf(who)).toMatchObject({ status: 'revoked', stopped: 'ended' });

      const paused = await buyer();
      await plan(paused, { pause: true });
      await app.begin((tx) => followOrder(tx, paused.orderId, day(1)));
      expect(await licenceOf(paused)).toMatchObject({ status: 'suspended', stopped: 'paused' });
      // The table holds to it too.
      await expect(
        app`UPDATE entitlements SET status = 'active' WHERE id = ${paused.copy}`,
      ).rejects.toThrow('entitlements_stopped');
      await expect(
        app`UPDATE entitlements SET status = 'active', revoked_at = NULL WHERE id = ${who.copy}`,
      ).rejects.toThrow('entitlements_stopped');
    });

    it('a free copy that ended for a breach does not come back by itself', async () => {
      const { userId, creatorId } = await seedCreator(db.sql, 'eve_s');
      await db.sql`UPDATE creators SET tier = 'full' WHERE id = ${creatorId}`;
      await db.sql`
        INSERT INTO channels (creator_id, platform, platform_channel_id, verified_via)
        VALUES (${creatorId}, 'twitch', ${creatorId}, 'oauth')
      `;
      await db.sql`
        UPDATE games SET status = 'playtest', playtest_ends_at = ${day(60)} WHERE slug = 'cozy'
      `;
      await giveFreeCopies(db.sql, NOW, userId);
      const copies = (await personLicences(app, [userId])).filter(({ kind }) => kind !== 'creator');
      const [copy] = copies;
      if (copy?.kind !== 'playtest') throw new Error('no playtest copy');
      const who = { userId, copy: copy.id } as Buyer;
      await plan(who);
      expect((await said(who))[0]?.[2]).toContain('Bought: false.');
      await end(who);
      const given = await giveFreeCopies(db.sql, day(20), userId);
      expect(given).toEqual({ creator: 0, playtest: 0 });
      // And we can give it back.
      await giveBack(who, day(30));
      expect(await licenceOf(who)).toMatchObject({ status: 'active', stopped: null });
    });
  });

  describe('keeping it, giving it up and giving it back', () => {
    it('a copy that they keep stays on hold while its payment is in dispute', async () => {
      const who = await buyer({ status: 'disputed' });
      await plan(who, { breach: 'fraud', pause: true });
      await keep(who, day(2), 'wrong');
      expect(await licenceOf(who)).toMatchObject({ status: 'suspended', stopped: null });
      expect((await said(who)).at(-1)?.[2]).toBe('Paused: true. Disputed: true.');
      expect((await audit(who.copy))[1]?.after).toMatchObject({
        ...{ status: 'suspended', stopped: null, why: 'wrong' },
      });
    });

    it('gives a licence up for good because its owner asks (14.6), and an open case with it', async () => {
      const who = await buyer();
      await giveUp(who);
      expect(await licenceOf(who)).toMatchObject({
        ...{ status: 'revoked', stopped: 'ended', endedAt: NOW, case: null },
        thread: { messages: 1 },
      });
      expect(await emails(who.userId)).toHaveLength(1);
      await expect(giveUp(who)).rejects.toEqual(refused('changed'));

      const inCase = await buyer();
      await plan(inCase);
      await writes(inCase, 'Fine, take it.', day(1));
      const { threadId } = await caseOf(inCase);
      await giveUp(inCase, day(2));
      expect(await licenceOf(inCase)).toMatchObject({
        ...{ status: 'revoked', case: { ended: { outcome: 'given_up' } } },
        thread: { id: threadId, messages: 3, waitingSince: null },
      });
      expect(await itemsAbout(threadId)).toEqual([]);
    });

    it('gives it back when we were wrong, in the same conversation (Buyer Terms 18.7)', async () => {
      const who = await buyer();
      await plan(who);
      await end(who);
      await writes(who, 'That was my brother.', day(20));
      expect(mayGiveBack(await licenceOf(who))).toBe(true);
      await giveBack(who);
      expect(await licenceOf(who)).toMatchObject({
        ...{ status: 'active', stopped: null, endedAt: null },
        ...{ case: { ended: { outcome: 'ended' } }, thread: { messages: 4, waitingSince: null } },
      });
      await expect(giveBack(who)).rejects.toEqual(refused('changed'));
      // A new breach is a new case, in a conversation of its own.
      const { threadId } = await caseOf(who);
      await plan(who, { now: day(40) });
      expect((await caseOf(who)).threadId).not.toBe(threadId);
    });

    it('does not give back a copy whose money went back', async () => {
      const who = await buyer();
      await plan(who);
      await end(who);
      await db.sql`UPDATE orders SET status = 'refunded' WHERE id = ${who.orderId}`;
      expect(mayGiveBack(await licenceOf(who))).toBe(false);
      await expect(giveBack(who)).rejects.toEqual(refused('changed'));
    });

    it('a refund meanwhile ends the case, and their next purchase has nothing to do with it', async () => {
      const who = await buyer();
      await plan(who, { pause: true });
      const { caseId } = await caseOf(who);
      await openLicenceItems(app, OVER);
      const item = only(await itemsAbout(caseId));
      await db.sql`
        UPDATE entitlements SET status = 'revoked', revoked_at = ${day(1)} WHERE id = ${who.copy}
      `;
      await expect(keep(who, OVER)).rejects.toEqual(refused('changed'));
      await openLicenceItems(app, OVER);
      expect((await evidence(item))[0]?.text).toContain('It is over');
      expect(await licenceOf(who)).toMatchObject({
        ...{ status: 'revoked', stopped: null, case: { ended: { outcome: 'gone' } } },
      });
      expect(await emails(who.userId)).toHaveLength(1);
    });
  });

  describe('what the database holds to, and for how long', () => {
    it('sends no email about a licence without a founder’s decision on record', async () => {
      const who = await buyer();
      await plan(who);
      const { threadId } = await caseOf(who);
      const [first] = await db.sql<{ id: string }[]>`
        SELECT id FROM support_messages WHERE thread_id = ${threadId}
      `;
      const forge = (copyOf: string) =>
        asApp(db.sql, async (tx) => {
          const id = randomUUID();
          await tx`
            INSERT INTO support_messages (id, thread_id, author, body_encrypted, body_key_version,
                                          sent_by, signature, created_at)
            SELECT ${id}, thread_id, author, body_encrypted, body_key_version, sent_by, signature,
                   created_at
            FROM support_messages WHERE id = ${first?.id ?? ''}
          `;
          await tx`
            INSERT INTO messages (recipient, support_message_id, kind, template_id, idempotency_key)
            VALUES (${who.email}, ${id}, 'service', 'support.answer', ${`forged:${id}`})
          `;
          await tx`
            INSERT INTO audit_log (actor, action, entity, after, at)
            VALUES (${`founder:${ada}`}, 'licence.end', ${`entitlement:${copyOf}`},
                    ${tx.json({ message: id })}, now())
          `;
          await tx`SET CONSTRAINTS ALL IMMEDIATE`;
        });
      await expect(forge(randomUUID())).rejects.toThrow('only when a founder sends it');
      await expect(forge(who.copy)).resolves.toBeUndefined();
      await db.sql`DELETE FROM founders WHERE user_id = ${ada}`;
      await expect(forge(who.copy)).rejects.toThrow('only when a founder sends it');
      await db.sql`INSERT INTO founders (user_id) VALUES (${ada})`;
    });

    it('keeps the conversation while its case is open, and deletes the case with it', async () => {
      const open = await buyer();
      const over = await buyer();
      await plan(open);
      await plan(over);
      await keep(over);
      const ago = (days: number) => new Date(Date.now() - days * DAY_MS);
      await db.sql`
        UPDATE support_threads SET updated_at = ${ago(800)}
        WHERE buyer_user_id IN (${open.userId}, ${over.userId})
      `;
      expect(await forgetSupport(app, { before: ago(730), limit: 100 })).toBe(1);
      expect((await licenceOf(open)).case).not.toBeNull();
      expect(await licenceOf(over)).toMatchObject({ status: 'active', case: null, thread: null });
      await expect(app`DELETE FROM licence_cases`).rejects.toThrow('permission denied');
    });

    it('goes with the account, and says nothing to somebody who has left', async () => {
      const who = await buyer();
      await plan(who, { pause: true });
      const { caseId, read } = await caseOf(who);
      await closeAccount(app, { userId: who.userId, scope: 'account', now: day(1) });
      const decided = { ...change(who.copy, day(2)), caseId, read, why: 'wrong' as const };
      await expect(keepLicence(app, { ...decided, letter: says('Kept') })).rejects.toEqual(
        refused('not_found'),
      );
    });

    it('stands in the history of whoever it is about, with what we wrote', async () => {
      const who = await buyer();
      await plan(who);
      const person = await personOf(app, who.userId);
      if (!person) throw new Error('nobody');
      const history = await personHistory(app, sealing, person, { before: null, limit: 10 });
      expect(JSON.stringify(history)).toContain('It ends: ');
    });
  });

  it('a paused copy takes no new device, and a kept one does again', async () => {
    const who = await buyer({ game: 'szr' });
    await plan(who, { pause: true });
    const activate = async (now: Date) => {
      const code = await app.begin((tx) =>
        startActivation(
          tx,
          { game: 'szr', installId: randomUUID(), platform: 'windows', deviceName: 'PC' },
          now,
        ),
      );
      const [row] = await db.sql<{ id: string }[]>`
        SELECT id FROM device_codes ORDER BY created_at DESC, id DESC LIMIT 1
      `;
      expect(code).not.toBeNull();
      return approveActivation(app, { activationId: row?.id ?? '', userId: who.userId }, now);
    };
    expect(await activate(day(1))).toEqual({ status: 'licence_suspended' });
    await keep(who, day(2));
    expect(await activate(day(2))).toMatchObject({ status: 'approved' });
  });
});
