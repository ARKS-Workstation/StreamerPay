import { randomUUID } from 'node:crypto';

import {
  generateKeyEntry,
  parseKeyring,
  supportReferenceIn,
  type Keyring,
  type SupportTopic,
} from '@sp/domain';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { makeAccountAt } from './accounts';
import { askAssistant, endAssistantQuestion } from './assistant';
import { closeAccount } from './closing';
import type { CrashLogReader } from './copy-details';
import { seedOrder, seedStreamer, type OrderToSeed } from './fixtures';
import {
  decideQueueItem,
  letterStart,
  liveEvidence,
  openQueueItems,
  readUpTo,
  type QueueItem,
} from './founder-queue';
import type { TransactionalQueue } from './messages';
import { seedSale } from './money-fixtures';
import { personOf } from './people';
import { personHistory } from './person-history';
import { QUEUE_KINDS, type EvidenceSection, type LetterToSend } from './queue-kinds';
import { askForRefund, refundStanding, requestReview } from './refund-requests';
import { storeReply, type IncomingReply } from './replies';
import { forgetSupport } from './forgetting';
import { shownBalances } from './shown-money';
import {
  getSupportThread,
  sendSupportRequest,
  supportGames,
  supportMessages,
  supportWaiting,
  type SupportRequest,
} from './support';
import { SUPPORT_TEMPLATE_ID, supportMail } from './support-answers';
import { asApp, atOnce, seedCreator, someoneWaits, useMigratedDatabase } from './test-helpers';

const NOW = new Date('2027-03-02T10:00:00Z');
const day = (n: number) => new Date(NOW.getTime() + n * 86_400_000);
const keyring = (): Keyring =>
  parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS');

/**
 * Buyer support (plan 14.1, M2.28), as the app role: what somebody writes on the form or by email
 * waits sealed for a founder, whose answer goes out with their decision and in no other way.
 */
describe('buyer support (M2.28)', () => {
  const db = useMigratedDatabase();
  const sealing = keyring();
  let app: postgres.Sql;
  let ada = '';
  let sent: { name: string; payload: object; priority: number }[] = [];
  const queue: TransactionalQueue = {
    send: async (name, { payload }, tx, priority = 0) => {
      await tx`SELECT 1`;
      sent.push({ name, payload, priority });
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
    const email = `buyer-${people}@buyer.test`;
    const seeded = await seedOrder(db.sql, { buyer: { email }, at: day(-5), ...order });
    return { ...seeded, email, userId: seeded.buyerUserId, copy: seeded.entitlementId ?? '' };
  };
  type Buyer = Awaited<ReturnType<typeof buyer>>;
  const write = (
    { userId, orderId }: Pick<Buyer, 'userId' | 'orderId'>,
    request: Partial<SupportRequest> = {},
    now = NOW,
  ) =>
    sendSupportRequest(
      app,
      sealing,
      {
        ...{ userId, topic: 'not_working', about: orderId, text: 'It stops at the menu.' },
        ...{ withDetails: false, key: randomUUID(), ...request },
      },
      now,
    );
  /** A conversation that waits, with its item. */
  const waiting = async (who: Buyer, request: Partial<SupportRequest> = {}, now = NOW) => {
    const result = await write(who, request, now);
    if (result.status !== 'sent') throw new Error(result.status);
    return { ...result, item: await itemOf(result.threadId) };
  };
  const itemsOf = async (threadId: string) =>
    (await openQueueItems(app)).items.filter(
      ({ subject }) => subject === `support_thread:${threadId}`,
    );
  const itemOf = async (threadId: string): Promise<QueueItem> => {
    const [item] = await itemsOf(threadId);
    if (!item) throw new Error('no item');
    return item;
  };
  const letter = (reference: string, change: Partial<LetterToSend> = {}): LetterToSend => ({
    ...{ subject: `The game doesn’t work (#${reference})`, text: 'Try the newest version.' },
    ...{ signature: 'Ada', accepted: [], queue, sealing, requestId: 'req-1', ...change },
  });
  const answer = async (
    { item, reference }: { item: QueueItem; reference: string },
    change: Partial<LetterToSend> = {},
    now = day(1),
  ) => {
    await decideQueueItem(app, item.id, {
      ...{ founderId: ada, decision: 'answer', letter: letter(reference, change), now },
    });
    const [email] = await db.sql<
      { id: string; recipient: string; support_message_id: string; template_id: string }[]
    >`
      SELECT m.id, m.recipient, m.support_message_id, m.template_id
      FROM messages m JOIN support_messages s ON s.id = m.support_message_id
      WHERE s.queue_item_id = ${item.id}
    `;
    if (!email) throw new Error('no email');
    return email;
  };
  /** An email to us, as the reply intake stores it. */
  const mail = (
    sender: string,
    subject: string,
    reply: Partial<IncomingReply> = {},
    text = 'Hm.',
  ) =>
    storeReply(
      app,
      { queue, sealing },
      {
        ...{ providerMessageId: `test:${randomUUID()}`, sender, senderCheck: 'pass' },
        words: { subject, text, whole: false, attachments: 1, quotedFor: [] },
        ...{ automatic: null, receivedAt: day(2), ...reply },
      },
      { requestId: 'req-2', now: day(2) },
    );
  const said = async (threadId: string) =>
    (await supportMessages(app, sealing, threadId, 50)).messages.map(
      ({ author, words }) => `${author}: ${words?.text ?? '?'}`,
    );
  const logs = (read: CrashLogReader['readEnd']): CrashLogReader => ({ readEnd: read });
  const reads = (item: QueueItem, crashLogs: CrashLogReader | null = null, now = NOW) =>
    liveEvidence({ sql: app, sealing, crashLogs, now }, item);
  const section = (sections: readonly EvidenceSection[], heading: string) =>
    sections.find((one) => one.heading === heading);
  const rowsOf = (sections: readonly EvidenceSection[], heading: string) =>
    Object.fromEntries(
      (section(sections, heading)?.rows ?? []).map(({ label, value }) => [
        label,
        'person' in value ? value.text : Object.values(value)[0],
      ]),
    );

  describe('the form', () => {
    it('starts a conversation that waits for a founder, with its words sealed', async () => {
      const maya = await buyer();
      const { threadId, reference, item } = await waiting(maya, { withDetails: true });
      expect(await getSupportThread(app, threadId)).toMatchObject({
        ...{ userId: maya.userId, email: maya.email, orderId: maya.orderId, game: 'Horror game' },
        ...{ entitlementId: maya.copy, topic: 'not_working', began: 'form', status: 'escalated' },
        ...{ reference, waitingSince: NOW },
      });
      // The queue has what it is about, and none of what they wrote.
      expect(item).toMatchObject({ kind: 'support', urgent: false, rule: null });
      expect(item.evidence).toEqual({
        ...{ topic: 'not_working', game: 'Horror game', again: false, flag: null },
      });
      const [row] = await db.sql`SELECT * FROM support_messages WHERE thread_id = ${threadId}`;
      expect(row).toMatchObject({ author: 'buyer', with_details: true, sent_by: null });
      expect(JSON.stringify(row)).not.toContain('menu');
      expect(Buffer.from(row?.body_encrypted as Buffer).toString('latin1')).not.toContain('menu');
      expect(await said(threadId)).toEqual(['buyer: It stops at the menu.']);
      // Nothing goes out by itself.
      expect(sent).toEqual([]);
    });

    it('takes the same message once, however often it is sent, and each other one', async () => {
      const maya = await buyer();
      const key = randomUUID();
      const results = await atOnce(
        db.sql,
        (tx) => tx`SELECT 1 FROM users WHERE id = ${maya.userId} FOR UPDATE`,
        Array.from({ length: 5 }, () => () => write(maya, { key })),
      );
      expect(new Set(results.map((one) => JSON.stringify(one))).size).toBe(1);
      const again = await write(maya, { key, text: 'Another text' });
      expect(again).toEqual(results[0]);
      const [count] = await db.sql`
        SELECT count(*)::int AS threads FROM support_threads WHERE buyer_user_id = ${maya.userId}
      `;
      expect(count).toEqual({ threads: 1 });
      expect(await write(maya)).not.toEqual(results[0]);
    });

    it('tells the founders at once of what cannot wait', async () => {
      const text = 'My 12 year old bought this without asking.';
      const { item } = await waiting(await buyer(), { topic: 'refunds', text });
      expect(item).toMatchObject({ urgent: true, evidence: { flag: 'child' } });
      expect(section(await reads(item), 'Why it can’t wait')).toBeUndefined();
      expect(QUEUE_KINDS.support.show(item.evidence)).toEqual([
        { heading: 'Why it can’t wait', text: 'It speaks of a child, or may come from one.' },
      ]);
      const mailed = await mail((await buyer()).email, 'Hi', {}, 'My lawyer will call you.');
      if (mailed.status !== 'support') throw new Error(mailed.status);
      expect(await itemOf(mailed.threadId)).toMatchObject({ urgent: true });
    });

    it('goes on from the assistant in the same conversation', async () => {
      const maya = await buyer();
      const chat = await askAssistant(
        app,
        sealing,
        {
          ...{ userId: maya.userId, threadId: null, key: randomUUID() },
          text: 'Do you sell keys?',
        },
        NOW,
      );
      if (chat.status !== 'ask') throw new Error(chat.status);
      const { threadId } = chat.talk;
      await endAssistantQuestion(app, sealing, chat.questionId, {
        ...{ reason: 'not_covered', topic: 'refunds', orderId: maya.orderId },
        ...{ requests: 1, cost: 0n, now: NOW },
      });
      // The form knows what it is about, and nobody waits before it is sent.
      expect(await getSupportThread(app, threadId)).toMatchObject({
        ...{ status: 'open', topic: 'refunds', orderId: maya.orderId, entitlementId: maya.copy },
      });
      expect(await itemsOf(threadId)).toEqual([]);

      const bo = await buyer();
      const others = await waiting(bo, { chat: threadId });
      expect(others.threadId).not.toBe(threadId);
      const sentOn = await waiting(maya, { chat: threadId, topic: 'other', about: null });
      expect(sentOn.threadId).toBe(threadId);
      expect(sentOn.item.evidence).toMatchObject({ topic: 'other', again: false });
      expect(await getSupportThread(app, threadId)).toMatchObject({
        ...{ began: 'assistant', status: 'escalated', topic: 'other', orderId: null },
      });
      expect(await said(threadId)).toEqual([
        ...['buyer: Do you sell keys?', 'buyer: It stops at the menu.'],
      ]);
      // Sent from the same page once more, it is another message of that conversation.
      const more = await waiting(maya, { chat: threadId, text: 'And this.' });
      expect(more.item.id).toBe(sentOn.item.id);
      // An order that is somebody else's is not taken from the assistant.
      const third = await askAssistant(
        app,
        sealing,
        { ...{ userId: maya.userId, threadId: null, key: randomUUID() }, text: 'Hm?' },
        NOW,
      );
      if (third.status !== 'ask') throw new Error(third.status);
      await endAssistantQuestion(app, sealing, third.questionId, {
        ...{ reason: 'unsure', orderId: bo.orderId, requests: 1, cost: 0n, now: NOW },
      });
      expect(await getSupportThread(app, third.talk.threadId)).toMatchObject({ orderId: null });
    });

    it('refuses what is not theirs', async () => {
      const [maya, bo, unpaid] = [await buyer(), await buyer(), await buyer({ status: 'expired' })];
      expect(await write(maya, { about: bo.orderId })).toEqual({ status: 'refused' });
      expect(await write(maya, { about: bo.copy })).toEqual({ status: 'refused' });
      expect(await write(maya, { about: randomUUID() })).toEqual({ status: 'refused' });
      expect(await write(maya, { about: 'x' })).toEqual({ status: 'refused' });
      expect(await write(unpaid)).toEqual({ status: 'refused' });
      const key = randomUUID();
      expect(await write(maya, { key })).toMatchObject({ status: 'sent' });
      expect(await write(bo, { key })).toEqual({ status: 'refused' });
      // Two people with one key at the same moment: one of them is told, and nothing breaks.
      const shared = randomUUID();
      const both = await atOnce(
        db.sql,
        (tx) => tx`SELECT 1 FROM users WHERE id IN (${maya.userId}, ${bo.userId}) FOR UPDATE`,
        [maya, bo].map((who) => () => write(who, { key: shared })),
      );
      expect(both.map(({ status }) => status).sort()).toEqual(['refused', 'sent']);
      // About no game at all.
      const other = await waiting(maya, { about: null, topic: 'other' });
      expect(other.item.evidence).toMatchObject({ topic: 'other', game: null });
      await db.sql`UPDATE users SET deleted_at = now() WHERE id = ${bo.userId}`;
      expect(await write(bo)).toEqual({ status: 'refused' });
    });

    it('offers each order they paid and each free copy, with what would go along', async () => {
      const maya = await buyer({ taxCents: 270n });
      await buyer({ buyer: { userId: maya.userId }, game: 'cozy', status: 'expired' });
      const [game] = await db.sql<{ id: string }[]>`SELECT id FROM games WHERE slug = 'szr'`;
      const copies = await db.sql<{ id: string }[]>`
        INSERT INTO entitlements (user_id, game_id, kind, created_at)
        VALUES (${maya.userId}, ${game?.id ?? ''}, 'review', ${day(-1)}) RETURNING id
      `;
      const installId = await activate(maya);
      await crash(maya, installId, { at: day(-1), key: 'horror/a.log' });
      await crash(maya, installId, { at: day(-2), key: null });
      expect(await supportGames(app, maya.userId)).toEqual([
        {
          ...{ about: copies[0]?.id, orderId: null, entitlementId: copies[0]?.id },
          ...{ game: 'SZR racing', kind: 'review', at: day(-1), totalCents: null },
          ...{ devices: 0, crashLogs: 0 },
        },
        {
          ...{ about: maya.orderId, orderId: maya.orderId, entitlementId: maya.copy },
          ...{ game: 'Horror game', kind: 'purchase', at: day(-5), totalCents: 3269n },
          ...{ devices: 1, crashLogs: 1 },
        },
      ]);
      const { item, threadId } = await waiting(maya, { about: copies[0]?.id ?? '' });
      expect(await getSupportThread(app, threadId)).toMatchObject({
        ...{ orderId: null, entitlementId: copies[0]?.id, game: 'SZR racing' },
      });
      expect(rowsOf(await reads(item), 'The copy')).toMatchObject({
        ...{ Game: 'SZR racing', Kind: 'Review copy', Licence: 'Active' },
      });
      await db.sql`
        UPDATE entitlements SET status = 'revoked', revoked_at = now() WHERE id = ${copies[0]?.id ?? ''}
      `;
      expect((await supportGames(app, maya.userId)).map(({ kind }) => kind)).toEqual(['purchase']);
    });
  });

  /** Activates a copy on a computer, as `/activate` leaves it. */
  const activate = async (
    { userId, copy, gameId }: Pick<Buyer, 'userId' | 'copy' | 'gameId'>,
    { name = 'Attic PC', at = day(-4) } = {},
  ) => {
    const installId = randomUUID();
    await db.sql`
      INSERT INTO devices (install_id, user_id, game_id, platform, entitlement_id, device_name,
                           first_seen, last_seen)
      VALUES (${installId}, ${userId}, ${gameId}, 'windows', ${copy}, ${name}, ${at}, ${at})
    `;
    return installId;
  };
  const crash = (
    { gameId }: Pick<Buyer, 'gameId'>,
    installId: string,
    { at, key, version = '1.0.2' }: { at: Date; key: string | null; version?: string },
  ) => db.sql`
    INSERT INTO crash_reports (id, game_id, install_id, version, platform, signature_hash,
                               log_object_key, occurred_at, created_at)
    VALUES (${randomUUID()}, ${gameId}, ${installId}, ${version}, 'windows', ${'5c'.repeat(32)},
            ${key}, ${at}, ${at})
  `;

  describe('what a founder reads', () => {
    it('has what waits first, then who wrote it and the order', async () => {
      const maya = await buyer({ taxCents: 270n });
      const { item } = await waiting(maya, { topic: 'refunds', text: 'I want my\n\nmoney back.' });
      const sections = await reads(item);
      expect(sections.map(({ heading }) => heading)).toEqual([
        'What they wrote',
        'Who wrote it',
        'The order',
      ]);
      expect(sections[0]).toEqual({
        ...{ heading: 'What they wrote', text: 'I want my\n\nmoney back.' },
        rows: [{ label: 'Written', value: { at: NOW.toISOString() } }],
      });
      expect(rowsOf(sections, 'Who wrote it')).toMatchObject({
        ...{ Address: maya.email, Orders: '1', 'Refunds before': '0', Conversations: '1' },
      });
      expect(rowsOf(sections, 'The order')).toEqual({
        ...{ Game: 'Horror game', Bought: day(-5).toISOString(), Paid: 3269, State: 'Paid' },
        ...{ Licence: 'Active', Played: 'We have no playtime for it', Order: maya.orderId },
        'Refund by the rules': 'Yes: in time, and never activated',
      });
    });

    it('says what the refund rules say, and what became of an order', async () => {
      const rule = async (order: OrderToSeed) => {
        const { item } = await waiting(await buyer(order));
        const rows = rowsOf(await reads(item), 'The order');
        return [rows.State, rows.Licence, rows['Refund by the rules']];
      };
      expect(await rule({ at: day(-20) })).toEqual(['Paid', 'Active', 'No: too late']);
      expect(await rule({ status: 'refunded' })).toEqual(['Refunded', 'Ended', undefined]);
      expect(await rule({ status: 'disputed' })).toEqual([
        ...['In dispute at their bank', 'Paused', undefined],
      ]);
      // They asked in time, and only have to confirm it: that day is the one that counts.
      const maya = await buyer({ at: day(-15) });
      await askForRefund(app, { ...maya, timeZone: null }, day(-2));
      const { item } = await waiting(maya);
      expect(rowsOf(await reads(item), 'The order')).toMatchObject({
        'Refund asked for': day(-2).toISOString(),
        'Refund by the rules': 'Yes: in time, and never activated',
      });
    });

    it('goes by the day that counts in the buyer’s library, also after a founder’s no', async () => {
      const maya = await buyer({ at: day(-16) });
      const words = { path: 'legal_rights', message: 'Please.', withDetails: false } as const;
      const ask = (now: Date) => requestReview(app, { ...maya, ...words }, now);
      const refuse = async (now: Date) => {
        const asked = (await openQueueItems(app)).items.find(({ evidence }) =>
          JSON.stringify(evidence).includes(maya.orderId),
        );
        await decideQueueItem(app, asked?.id ?? '', {
          ...{ founderId: ada, decision: 'decline', reason: 'It starts here.', now },
        });
      };
      // Asked for and turned down on day 13, and today is day 16.
      await ask(day(-3));
      await refuse(day(-3));
      const { item } = await waiting(maya);
      const goesOn = {
        'Refund asked for': day(-3).toISOString(),
        'Refund by the rules': 'Yes: in time, and never activated',
      };
      const read = async (now = NOW) => rowsOf(await reads(item, null, now), 'The order');
      expect(await read()).toMatchObject({
        ...{ ...goesOn, 'Refund declined': day(-3).toISOString() },
      });
      expect(await refundStanding(app, { ...maya, timeZone: null }, NOW)).toMatchObject({
        ...{ stands: 'with_buyer', askedAt: day(-3), answer: 'refund' },
      });
      // While another request of theirs is with a person, the first day counts as well.
      await ask(NOW);
      expect(await read()).toMatchObject(goesOn);
      await refuse(NOW);
      expect(await read()).toMatchObject({ ...goesOn, 'Refund declined': NOW.toISOString() });

      // A week after the first, only that they were turned down is left.
      const later = await read(day(4.1));
      expect(later).toMatchObject({ 'Refund by the rules': 'No: too late' });
      expect(later).not.toHaveProperty('Refund asked for');
      expect(later).toHaveProperty('Refund declined');
    });

    it('has crash logs and system details only while they let us, and for 90 days', async () => {
      const maya = await buyer();
      const installId = await activate(maya);
      await activate(maya, { name: 'Laptop', at: day(-3) });
      for (const n of [1, 2, 3, 4]) {
        await crash(maya, installId, { at: day(-n), key: `horror/${n}.log`, version: `1.0.${n}` });
      }
      const asked: string[] = [];
      const reader = logs(async (key) => {
        asked.push(key);
        return key.endsWith('2.log') ? null : `<b>${key}</b>`;
      });

      const without = await waiting(maya);
      expect(
        section(await reads(without.item, reader), 'Crash logs and system details')?.text,
      ).toBe('None: they did not send any, or it was more than 90 days ago.');
      expect(asked).toEqual([]);

      const along = await waiting(maya, { withDetails: true });
      const sections = await reads(along.item, reader);
      expect(section(sections, 'System details')?.rows?.slice(0, 3)).toEqual([
        { label: 'Computer', value: { text: 'Laptop, Windows' } },
        { label: 'Activated', value: { at: day(-3).toISOString() } },
        { label: 'Last online', value: { at: day(-3).toISOString() } },
      ]);
      expect(section(sections, 'Crash log 1 of 4')).toEqual({
        ...{ heading: 'Crash log 1 of 4', text: '<b>horror/1.log</b>' },
        rows: [
          { label: 'Crashed', value: { at: day(-1).toISOString() } },
          { label: 'Version', value: { text: '1.0.1, Windows' } },
        ],
      });
      expect(section(sections, 'Crash log 2 of 4')?.text).toMatch(/no longer there/);
      expect(asked).toEqual(['horror/1.log', 'horror/2.log', 'horror/3.log']);
      expect(section(sections, 'Crash log 4 of 4')).toBeUndefined();

      // A crash after they wrote is theirs to send along with another message.
      await crash(maya, installId, { at: day(1), key: 'horror/later.log' });
      asked.length = 0;
      await reads(along.item, reader, day(2));
      expect(asked).toEqual(['horror/1.log', 'horror/2.log', 'horror/3.log']);
      // Without a key, or without an answer from the bucket, the rest still shows.
      const text = async (crashLogs: CrashLogReader | null) =>
        section(await reads(along.item, crashLogs), 'Crash log 1 of 4')?.text;
      expect(await text(null)).toMatch(/no key for the crash logs/);
      const down = logs(() => Promise.reject(new Error('timed out')));
      expect(await text(down)).toMatch(/could not be read just now/);

      // An old message no longer lets us look.
      const old = await waiting(maya, { withDetails: true }, day(-100));
      const { heading } = (await reads(old.item, reader)).at(-1) ?? { heading: '' };
      expect(heading).toBe('Crash logs and system details');
    });

    it('shows why orders counted as a streamer’s own, on an objection to it', async () => {
      const { userId } = await seedCreator(db.sql, 'objector');
      const code = await app.begin(async (tx) => {
        const [row] = await tx<{ code: string }[]>`
          INSERT INTO creator_codes (creator_id, code)
          SELECT id, 'OBJECTOR' FROM creators WHERE user_id = ${userId} RETURNING code
        `;
        return row?.code ?? '';
      });
      const own = await buyer({ code, attribution: 'self_purchase' });
      await buyer({ code });
      const { item } = await waiting(
        { ...own, userId },
        { topic: 'other', about: null, text: 'That was my flatmate.' },
      );
      const sections = await reads(item);
      expect(section(sections, 'Orders that counted as their own purchase')).toMatchObject({
        text: expect.stringMatching(/never why it did not/) as string,
        rows: [
          { label: 'Horror game', value: { at: day(-5).toISOString() } },
          {
            label: 'Because',
            value: { text: 'bought from the streamer’s own account' },
          },
          { label: 'Order', value: { code: own.orderId } },
        ],
      });
      expect(rowsOf(sections, 'Who wrote it')).toMatchObject({ Streamer: 'objector, active' });
      // Nobody else's conversation has it.
      const { item: buyers } = await waiting(own);
      expect(section(await reads(buyers), 'Orders that counted as their own purchase')).toBe(
        undefined,
      );
    });

    it('shows a conversation that cannot be opened, or that is gone', async () => {
      const maya = await buyer();
      const { item, threadId } = await waiting(maya);
      const other = await liveEvidence({ sql: app, sealing: keyring() }, item);
      expect(other[0]?.text).toBe('It cannot be opened with the keys we have.');
      await db.sql`DELETE FROM support_threads WHERE id = ${threadId}`;
      expect(await reads(item)).toEqual([
        {
          heading: 'What they wrote',
          text: 'This conversation is no longer here: whoever wrote it has deleted their account.',
        },
      ]);
      // It can still be closed, and sends nothing.
      expect(await letterStart({ sql: app, sealing }, item, { id: ada, now: NOW })).toBeNull();
      await decideQueueItem(app, item.id, { founderId: ada, decision: 'close', now: NOW });
    });
  });

  describe('the answer', () => {
    it('goes out with the decision, ahead of other mail, to where they are signed in', async () => {
      const maya = await buyer();
      const thread = await waiting(maya);
      const start = await letterStart(
        ...([{ sql: app, sealing }, thread.item, { id: ada, now: NOW }] as const),
      );
      expect(start).toMatchObject({
        decision: 'answer',
        start: {
          ...{ to: maya.email, subject: `The game doesn’t work (#${thread.reference})` },
          ...{ text: '', signature: '', blocked: null, waiting: false, rejected: null },
        },
      });
      const email = await answer(thread);
      expect(email).toMatchObject({ recipient: maya.email, template_id: SUPPORT_TEMPLATE_ID });
      expect(sent).toEqual([
        { name: 'message-send', payload: { messageId: email.id }, priority: 1 },
      ]);
      expect(await supportMail(app, sealing, email.support_message_id)).toEqual({
        ...{ subject: `The game doesn’t work (#${thread.reference})`, signature: 'Ada' },
        ...{ text: 'Try the newest version.', answers: 'It stops at the menu.', notice: false },
      });
      // What the buyer wrote is no email of ours.
      const [theirs] = await db.sql<{ id: string }[]>`
        SELECT id FROM support_messages WHERE thread_id = ${thread.threadId} AND author = 'buyer'
      `;
      expect(await supportMail(app, sealing, theirs?.id ?? '')).toBeNull();
      expect(await getSupportThread(app, thread.threadId)).toMatchObject({
        ...{ status: 'answered', waitingSince: null },
      });
      expect(await itemsOf(thread.threadId)).toEqual([]);
      // The next letter starts with the name under this one.
      const next = await waiting(await buyer());
      const again = await letterStart({ sql: app, sealing }, next.item, { id: ada, now: day(2) });
      expect(again?.start.signature).toBe('Ada');
      // Read again later, it has the answer after what waits.
      const [item] = await db.sql<{ id: string }[]>`
        SELECT id FROM founder_queue_items WHERE subject = ${`support_thread:${thread.threadId}`}
      `;
      const headings = (await reads({ ...thread.item, id: item?.id ?? '' })).map((s) => s.heading);
      expect(headings).toEqual([
        ...['Who wrote it', 'The order', 'What they wrote', 'What we answered'],
        'Crash logs and system details',
      ]);
    });

    it('starts from the figures that a streamer sees on their own pages', async () => {
      const maya = await seedStreamer(db.sql, 'maya_asks');
      const leo = await seedStreamer(db.sql, 'leo_sells', { invitedBy: maya });
      await seedSale(db.sql, { code: maya.code, at: day(-3) });
      await seedSale(db.sql, { code: leo.code, at: day(-2) });
      const asked = await waiting({ userId: maya.userId, orderId: '' } as Buyer, {
        about: null,
        topic: 'other',
        text: 'Is my pending total right?',
      });
      const start = await letterStart({ sql: app, sealing }, asked.item, { id: ada, now: NOW });
      const shown = await shownBalances(app, maya.creatorId, NOW);
      // Her own sale, and nothing of Leo's: he is the only one of hers who sells (36.18).
      expect(start?.start.facts.figures).toEqual({
        ...{ pendingCents: shown.pendingCents, salesCount: 1 },
      });
      expect(shown.pendingCents).toBe(762n);
    });

    it('is refused by the database when no founder wrote it', async () => {
      const maya = await buyer();
      const thread = await waiting(maya);
      const [message] = await db.sql<{ id: string }[]>`
        SELECT id FROM support_messages WHERE thread_id = ${thread.threadId}
      `;
      const email = (tx: postgres.TransactionSql, about: string, recipient = maya.email) => tx`
        INSERT INTO messages (recipient, kind, template_id, idempotency_key, support_message_id)
        VALUES (${recipient}, 'service', 'support.answer', ${`support_answer:${randomUUID()}`}, ${about})
      `;
      // About the buyer's own message.
      await expect(app.begin((tx) => email(tx, message?.id ?? ''))).rejects.toThrow(
        'an answer goes out only when a founder sends it',
      );
      // A founder's words without their decision, and a decision that was no answer.
      const pretend = (item: string | null) =>
        app.begin(async (tx) => {
          const id = randomUUID();
          await tx`
            INSERT INTO support_messages (id, thread_id, author, body_encrypted, body_key_version,
                                          sent_by, signature, queue_item_id, created_at)
            VALUES (${id}, ${thread.threadId}, 'founder', ${Buffer.alloc(40)}, 1, ${ada}, 'Ada',
                    ${item}, ${NOW})
          `;
          await email(tx, id);
        });
      await expect(pretend(null)).rejects.toThrow('an answer goes out only when a founder');
      await expect(pretend(thread.item.id)).rejects.toThrow('only when a founder sends it');
      await decideQueueItem(app, thread.item.id, { founderId: ada, decision: 'close', now: NOW });
      await expect(pretend(thread.item.id)).rejects.toThrow('only when a founder sends it');
      // An item about another conversation, which the same founder did answer.
      const other = await waiting(maya);
      const { support_message_id: said } = await answer(other);
      await expect(pretend(other.item.id)).rejects.toThrow('only when a founder sends it');
      // To somebody else's address.
      await db.sql`DELETE FROM messages WHERE support_message_id = ${said}`;
      await expect(app.begin((tx) => email(tx, said, 'bo@buyer.test'))).rejects.toThrow(
        'only when a founder sends it',
      );
      await app.begin((tx) => email(tx, said));
    });

    it('needs the reference in its subject, and somebody to write to', async () => {
      const maya = await buyer();
      const thread = await waiting(maya);
      const refused = async (change: Partial<LetterToSend>, why: string | RegExp) => {
        await expect(answer(thread, change)).rejects.toThrow(why);
        expect(await itemsOf(thread.threadId)).toHaveLength(1);
      };
      await refused({ subject: 'Your message' }, `Put (#${thread.reference}) back`);
      await refused({ subject: 'Your message (#K7Q2MD)' }, `Put (#${thread.reference}) back`);
      const blocked = async () =>
        (await letterStart({ sql: app, sealing }, thread.item, { id: ada, now: NOW }))?.start
          .blocked ?? null;
      const stop = (reason: string) => db.sql`
        INSERT INTO suppressions (email_normalized, reason, source)
        VALUES (${maya.email}, ${reason}, 'test')
        ON CONFLICT (email_normalized) DO UPDATE SET reason = excluded.reason
      `;
      // An unsubscribe is about other mail.
      await stop('unsubscribe');
      expect(await blocked()).toBeNull();
      await stop('bounce');
      expect(await blocked()).toMatch(/bounces/);
      await refused({}, /bounces/);
      await db.sql`UPDATE users SET deleted_at = now() WHERE id = ${maya.userId}`;
      expect(await blocked()).toMatch(/deleted their account/);
      await refused({}, /deleted their account/);
    });

    it('is refused, as is closing, when more was written than the founder had read', async () => {
      const maya = await buyer();
      const thread = await waiting(maya);
      const seen = (await readUpTo(app, thread.item)) ?? '';
      expect(seen).toBe('1');
      await mail(maya.email, `Re: Support (#${thread.reference})`, {}, 'And now it burns.');
      for (const decision of ['close', 'answer']) {
        await expect(
          decideQueueItem(app, thread.item.id, {
            ...{ founderId: ada, decision, readUpTo: seen, now: day(2) },
            letter: decision === 'answer' ? letter(thread.reference) : null,
          }),
        ).rejects.toMatchObject({ code: 'more_to_read' });
      }
      expect(await itemsOf(thread.threadId)).toHaveLength(1);
      const now = (await readUpTo(app, thread.item)) ?? '';
      await decideQueueItem(app, thread.item.id, {
        ...{ founderId: ada, decision: 'close', readUpTo: now, now: day(2) },
      });
      expect(await getSupportThread(app, thread.threadId)).toMatchObject({ status: 'closed' });
    });

    it('never closes over a message that comes at the same moment', async () => {
      for (let round = 0; round < 4; round += 1) {
        const maya = await buyer();
        const thread = await waiting(maya);
        const [decided, taken] = await Promise.allSettled([
          decideQueueItem(app, thread.item.id, {
            ...{ founderId: ada, decision: 'close', readUpTo: '1', now: day(2) },
          }),
          mail(maya.email, `Re: (#${thread.reference})`),
        ]);
        expect(taken).toMatchObject({ status: 'fulfilled', value: { status: 'support' } });
        // Whichever was first, the message waits for a founder.
        expect(await getSupportThread(app, thread.threadId)).toMatchObject({ status: 'escalated' });
        const [open] = await itemsOf(thread.threadId);
        expect(open?.id === thread.item.id).toBe(decided.status === 'rejected');
      }
      // In the order that could stop both: the email is about to open the item that a decision,
      // which does not say how far it had read, holds and will not let go before the email is done.
      const maya = await buyer();
      const thread = await waiting(maya);
      const running: Promise<unknown>[] = [];
      await db.sql.begin(async (tx) => {
        await tx`SELECT 1 FROM support_threads WHERE id = ${thread.threadId} FOR UPDATE`;
        running.push(mail(maya.email, `Re: (#${thread.reference})`));
        await someoneWaits(db.sql);
        running.push(
          decideQueueItem(app, thread.item.id, {
            ...{ founderId: ada, decision: 'close', now: day(2) },
          }),
        );
        await someoneWaits(db.sql, 2);
      });
      expect(await Promise.allSettled(running)).toMatchObject([
        { status: 'fulfilled', value: { status: 'support' } },
        { status: 'fulfilled' },
      ]);
    });
  });

  describe('email', () => {
    it('comes back into the conversation that it answers, which waits again', async () => {
      const maya = await buyer();
      const thread = await waiting(maya);
      await answer(thread);
      const subject = `AW: The game doesn’t work (#${thread.reference})`;
      const taken = await mail(
        maya.email.toUpperCase().toLowerCase(),
        subject,
        {},
        'Same as before.',
      );
      expect(taken).toMatchObject({ status: 'support', threadId: thread.threadId, stopped: false });
      expect(await getSupportThread(app, thread.threadId)).toMatchObject({
        ...{ status: 'escalated', waitingSince: day(2) },
      });
      const item = await itemOf(thread.threadId);
      expect(item.id).not.toBe(thread.item.id);
      expect(item.evidence).toMatchObject({ again: true, game: 'Horror game' });
      const [first] = await reads(item);
      expect(first).toMatchObject({ heading: 'What they wrote', text: 'Same as before.' });
      expect(first?.rows).toEqual([
        { label: 'Written', value: { at: day(2).toISOString() } },
        { label: 'Subject', value: { text: subject } },
        { label: 'Address check', value: { text: 'Passed' } },
        { label: 'Files', value: { text: '1, which we do not keep' } },
      ]);
      // It is no reply to our mail for streamers: nothing sorts it, and Claude never sees it.
      const [stored] = await db.sql`SELECT count(*)::int AS n FROM inbound_replies`;
      expect(stored).toEqual({ n: 0 });
      expect(sent.map(({ name }) => name)).toEqual(['message-send']);
      // An answer to what came by email does not quote it: anybody can write from an address.
      const email = await answer({ item, reference: thread.reference });
      expect(await supportMail(app, sealing, email.support_message_id)).toMatchObject({
        answers: null,
      });
      // The same delivery again changes nothing.
      const twice = { providerMessageId: 'test:twice' };
      expect((await mail(maya.email, subject, twice)).status).toBe('support');
      expect((await mail(maya.email, subject, twice)).status).toBe('repeated');
      expect(await said(thread.threadId)).toHaveLength(5);
    });

    it('from a buyer without a reference is a conversation of its own', async () => {
      const maya = await buyer();
      const first = await mail(maya.email, 'Re: Your receipt', {}, 'Where is my game?');
      expect(first).toMatchObject({ status: 'support' });
      if (first.status !== 'support') return;
      expect(await getSupportThread(app, first.threadId)).toMatchObject({
        ...{ began: 'email', topic: 'other', status: 'escalated', orderId: null },
      });
      // While that one waits, more of theirs joins it.
      const second = await mail(maya.email, 'Hello??');
      expect(second).toMatchObject({ status: 'support', threadId: first.threadId });
      expect(await itemsOf(first.threadId)).toHaveLength(1);
      const { reference } = (await getSupportThread(app, first.threadId)) ?? { reference: '' };
      await answer(
        { item: await itemOf(first.threadId), reference },
        { subject: `Your game (#${reference})` },
        day(2),
      );
      const third = await mail(maya.email, 'Something new');
      expect(third).toMatchObject({ status: 'support' });
      expect(third).not.toMatchObject({ threadId: first.threadId });
    });

    it('from an address with a tag is its owner’s, where somebody else has the one without', async () => {
      // At this provider nobody knows whether a tag is ignored, so they are two people.
      const [plain, tagged] = ['kim@tags.test', 'kim+games@tags.test'];
      const people = new Map<string, string>();
      for (const email of [plain, tagged]) {
        await app.begin((tx) => makeAccountAt(tx, email));
        const [user] = await db.sql<{ id: string }[]>`SELECT id FROM users WHERE email = ${email}`;
        const { buyerUserId } = await seedOrder(db.sql, { buyer: { userId: user?.id ?? '' } });
        people.set(email, buyerUserId);
      }
      expect(new Set(people.values()).size).toBe(2);
      for (const email of [tagged, plain]) {
        const first = await mail(email, 'Where is my game?');
        if (first.status !== 'support') throw new Error(first.status);
        const thread = await getSupportThread(app, first.threadId);
        expect(thread).toMatchObject({ userId: people.get(email), email });
        // And so is their answer in it.
        const next = await mail(email, `Re: (#${thread?.reference ?? ''})`);
        expect(next).toMatchObject({ status: 'support', threadId: first.threadId });
      }
      // One with another tag is still taken for the only account that it can be.
      const bo = await buyer();
      const odd = bo.email.replace('@', '+shop@');
      const from = await mail(odd, 'Hello?');
      if (from.status !== 'support') throw new Error(from.status);
      expect(await getSupportThread(app, from.threadId)).toMatchObject({ userId: bo.userId });
    });

    it('is read although a mail tool put a mailing list’s header on it', async () => {
      const maya = await buyer();
      const thread = await waiting(maya);
      await answer(thread);
      const list = { automatic: 'list' } as const;
      const still = 'It still does not start.';
      const back = await mail(maya.email, `Re: (#${thread.reference})`, list, still);
      expect(back).toMatchObject({ status: 'support', threadId: thread.threadId });
      expect(await said(thread.threadId)).toContain(`buyer: ${still}`);
      expect(await itemsOf(thread.threadId)).toHaveLength(1);
      // Without the reference as well, since we know who buys here.
      const bo = await buyer();
      expect((await mail(bo.email, 'My game', list, 'Where is it?')).status).toBe('support');
      // A newsletter that somebody signed us up for is still a program's, and so is a bounce.
      const news = await mail('news@letter.test', 'This week', list, 'Read on');
      expect(news).toMatchObject({ status: 'stored', next: 'automatic' });
      const away = await mail(maya.email, `Re: (#${thread.reference})`, {
        automatic: 'auto_reply',
      });
      expect(away).toMatchObject({ status: 'stored', next: 'automatic' });
    });

    it('goes the way of a reply when it is not a buyer’s, or not surely', async () => {
      const maya = await buyer();
      const { reference, threadId } = await waiting(maya);
      const subject = `Re: (#${reference})`;
      const usual = async (sender: string, reply: Partial<IncomingReply> = {}, named = subject) => {
        expect((await mail(sender, named, reply)).status, sender).toBe('stored');
      };
      await usual('stranger@else.test');
      await usual(maya.email, { senderCheck: 'fail' });
      await usual(maya.email, { senderCheck: 'fail' }, 'No reference');
      await usual(maya.email, { automatic: 'auto_reply' });
      expect(await said(threadId)).toHaveLength(1);
      // A streamer, and a lead: they get mail from us that they may well be answering.
      const { userId } = await seedCreator(db.sql, 'streams_too');
      await usual('streams_too@example.com', {}, 'Re: Your code');
      await db.sql`
        INSERT INTO leads (email, email_normalized, import_batch_id, mx_ok)
        VALUES (${maya.email}, ${maya.email}, ${randomUUID()}, true)
      `;
      await usual(maya.email, {}, 'Re: About the revenue');
      // With the reference it is clear all the same.
      expect(await mail(maya.email, subject)).toMatchObject({ status: 'support', threadId });
      const theirs = await waiting({ ...maya, userId }, { about: null, topic: 'other' });
      expect(await mail('streams_too@example.com', `Re: (#${theirs.reference})`)).toMatchObject({
        status: 'support',
        threadId: theirs.threadId,
      });
    });

    it('that asks us to stop does so, and what else it says still arrives', async () => {
      const maya = await buyer();
      const { reference, threadId } = await waiting(maya);
      const suppressed = async () =>
        (await db.sql`SELECT reason FROM suppressions WHERE email_normalized = ${maya.email}`)[0];
      const only = await mail(maya.email, `Re: (#${reference})`, {}, 'Unsubscribe me.');
      expect(only).toMatchObject({ status: 'stored', stopped: true });
      expect(await suppressed()).toEqual({ reason: 'unsubscribe' });
      const more = 'Stop sending me emails about streams. And the game still crashes at the start.';
      const both = await mail(maya.email, `Re: (#${reference})`, {}, more);
      expect(both).toMatchObject({ status: 'support', threadId, stopped: true });
      expect(await said(threadId)).toContain(`buyer: ${more}`);
    });

    it('is taken twenty times a day from one address, then no more', async () => {
      const maya = await buyer();
      const { reference, threadId } = await waiting(maya);
      const statuses: string[] = [];
      for (let n = 0; n < 22; n += 1) {
        statuses.push((await mail(maya.email, `Re: (#${reference})`)).status);
      }
      expect(statuses.filter((status) => status === 'support')).toHaveLength(20);
      expect(statuses.slice(20)).toEqual(['stored', 'stored']);
      expect(await said(threadId)).toHaveLength(21);
      expect(await itemsOf(threadId)).toHaveLength(1);
      // Of a long conversation a founder sees the last of it, and hears how much there was.
      await db.sql`UPDATE support_messages SET created_at = created_at - interval '2 days'`;
      for (let n = 0; n < 15; n += 1) await mail(maya.email, `Re: (#${reference})`);
      const sections = await reads(await itemOf(threadId));
      expect(sections.filter(({ heading }) => heading === 'What they wrote')).toHaveLength(30);
      expect(section(sections, 'Before that')?.text).toBe('6 older messages.');
    });

    it('from an address that bounced lets our mail through again, so that the answer arrives', async () => {
      const maya = await buyer();
      const thread = await waiting(maya);
      await db.sql`
        INSERT INTO suppressions (email_normalized, reason, source)
        VALUES (${maya.email}, 'bounce', 'test')
      `;
      const subject = `Re: (#${thread.reference})`;
      const unproven = await mail(maya.email, subject, { senderCheck: 'none' });
      await expect(answer(thread)).rejects.toThrow(/bounces/);
      // Nor does the database let the app lift it for that one, or for somebody else's.
      const others = await mail((await buyer()).email, 'Hello');
      for (const wrong of [unproven, others]) {
        if (wrong.status !== 'support') throw new Error(wrong.status);
        const lifting = app.begin(async (tx) => {
          await tx`
            INSERT INTO audit_log (actor, action, entity, after)
            SELECT 'system:replies', 'email.unblock', 'suppression:' || id,
                   ${tx.json({ support_message: wrong.id })}
            FROM suppressions WHERE email_normalized = ${maya.email}
          `;
          await tx`DELETE FROM suppressions WHERE email_normalized = ${maya.email}`;
        });
        await expect(lifting).rejects.toThrow('a block is lifted only on record');
      }
      const taken = await mail(maya.email, subject);
      await answer({ ...thread, item: await itemOf(thread.threadId) });
      if (taken.status !== 'support') throw new Error(taken.status);
      const items = (await openQueueItems(app)).items.filter((i) => i.kind === 'email_unblock');
      const unblock = items.find((item) => item.subject === `support_message:${taken.id}`);
      expect(unblock).toBeDefined();
      if (unblock) {
        expect(await reads(unblock)).toEqual([
          {
            heading: 'The address',
            rows: [{ label: 'Address', value: { code: maya.email } }],
          },
        ]);
      }
    });
  });

  describe('upkeep', () => {
    it('knows who waits longest', async () => {
      await db.sql`
        UPDATE support_threads SET status = 'closed', waiting_since = NULL
        WHERE waiting_since IS NOT NULL
      `;
      expect(await supportWaiting(app)).toBeNull();
      const maya = await buyer();
      const thread = await waiting(maya, {}, day(-3));
      await waiting(await buyer(), {}, day(-1));
      // Writing again does not put them at the end of the line.
      await mail(maya.email, `Re: (#${thread.reference})`);
      expect(await supportWaiting(app)).toEqual({ since: day(-3), waiting: 2 });
    });

    it('keeps what was said as it was said, and deletes it with its emails', async () => {
      const maya = await buyer();
      /** By the database's own clock, which it asks itself. */
      const ago = (n: number) => new Date(Date.now() - n * 86_400_000);
      const thread = await waiting(maya, {}, ago(800));
      const { id, support_message_id: said } = await answer(thread, {}, ago(799));
      for (const change of [
        (tx: postgres.TransactionSql) => tx`UPDATE support_messages SET with_details = true`,
        (tx: postgres.TransactionSql) => tx`DELETE FROM support_messages`,
        (tx: postgres.TransactionSql) => tx`DELETE FROM support_threads`,
        (tx: postgres.TransactionSql) => tx`UPDATE support_threads SET buyer_user_id = ${ada}`,
        (tx: postgres.TransactionSql) => tx`UPDATE support_threads SET reference = 'K7Q2MD'`,
      ]) {
        await expect(asApp(db.sql, change)).rejects.toThrow(/permission denied/);
      }
      const young = await waiting(maya, {}, ago(700));
      await expect(forgetSupport(app, { before: ago(600), limit: 100 })).rejects.toThrow(
        'support are kept for 730 days',
      );
      expect(await forgetSupport(app, { before: ago(730), limit: 100 })).toBe(1);
      expect(await getSupportThread(app, thread.threadId)).toBeNull();
      expect(await getSupportThread(app, young.threadId)).not.toBeNull();
      const left = await db.sql`
        SELECT 1 FROM messages WHERE id = ${id}
        UNION ALL SELECT 1 FROM support_messages WHERE id = ${said}
      `;
      expect(left).toHaveLength(0);
    });

    it('goes with the account, the emails too', async () => {
      const maya = await buyer({ status: 'refunded', at: day(-200) });
      const thread = await waiting(maya, { about: null, topic: 'other' as SupportTopic });
      await answer(thread, { subject: `Hello (#${thread.reference})` });
      const waits = await waiting(maya, { about: null, topic: 'other' });
      await closeAccount(app, { userId: maya.userId, scope: 'account', now: day(3) });
      const left = await db.sql`
        SELECT id::text FROM support_threads WHERE buyer_user_id = ${maya.userId}
        UNION ALL SELECT id::text FROM messages WHERE recipient = ${maya.email}
      `;
      expect(left).toHaveLength(0);
      expect((await reads(waits.item))[0]?.text).toMatch(/deleted their account/);
      // And what they write from now on is a stranger's.
      const later = await mail(maya.email, `Re: (#${thread.reference})`);
      expect(later).toMatchObject({ status: 'stored', from: 'unknown' });
    });
  });

  it('is in the history of whoever wrote it, with our answer and the way to the queue', async () => {
    const maya = await buyer();
    const thread = await waiting(maya);
    const email = await answer(thread);
    const back = await mail(maya.email, `Re: (#${thread.reference})`, {}, 'Still broken.');
    const person = await personOf(app, maya.userId);
    if (!person) throw new Error('nobody');
    const history = await personHistory(app, sealing, person, { limit: 10 });
    const item = await itemOf(thread.threadId);
    // By its time: an answer that waits stands where it was queued.
    expect(history).toMatchObject([
      {
        ...{ what: 'support', id: back.status === 'support' ? back.id : '', senderCheck: 'pass' },
        words: { subject: `Re: (#${thread.reference})`, text: 'Still broken.' },
        item: { id: item.id, open: true },
      },
      {
        ...{ what: 'email', id: email.id, state: 'waiting', templateId: SUPPORT_TEMPLATE_ID },
        words: { text: 'Try the newest version.\n\nAda' },
      },
      {
        ...{ what: 'support', topic: 'not_working', reference: thread.reference },
        ...{ senderCheck: null, words: { subject: null, text: 'It stops at the menu.' } },
      },
    ]);
    const [other] = await personHistory(app, keyring(), person, { limit: 1 });
    expect(other).toMatchObject({ words: 'sealed' });
    // Of somebody else there is nothing.
    const bo = await personOf(app, (await buyer()).userId);
    if (!bo) throw new Error('nobody');
    expect(await personHistory(app, sealing, bo, { limit: 10 })).toEqual([]);
  });

  it('names each conversation by a word of its own', async () => {
    const maya = await buyer();
    const names = new Set<string>();
    for (let n = 0; n < 5; n += 1) names.add((await waiting(maya)).reference);
    expect(names.size).toBe(5);
    for (const name of names) expect(supportReferenceIn(`Re: (#${name})`)).toBe(name);
  });
});
