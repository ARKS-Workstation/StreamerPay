import { randomUUID } from 'node:crypto';

import {
  generateKeyEntry,
  parseKeyring,
  type Keyring,
  type ReplyCategory,
  type ReplyTopic,
} from '@sp/domain';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { approveBankAnswer, saveBankDraft } from './answer-bank';
import {
  answerAskedAt,
  answerMail,
  askForDraft,
  draftState,
  finishDraft,
  REPLY_DRAFT_JOB,
  REPLY_DRAFT_WINDOW_HOURS,
  reviveDrafts,
  waitingAnswers,
  type DraftWords,
} from './answers';
import { DecisionRefused } from './decision-refused';
import { decideQueueItem, letterStart, liveEvidence, openQueueItem } from './founder-queue';
import { MESSAGE_SEND_JOB, queueMessage, type TransactionalQueue } from './messages';
import type { LetterToSend } from './queue-kinds';
import { questionToFounders, storeReply, type IncomingReply } from './replies';
import { getReply, labelReply, settleReply, type ReplyWords } from './reply-record';
import type { ReplyDraftOutcome } from './schema/messages';
import { saveEmailPreferences, unsubscribeAddress } from './suppressions';
import { seedCreator, useMigratedDatabase } from './test-helpers';

const HOUR = 3_600_000;
const WROTE = new Date('2026-12-07T08:00:00Z');
const NOW = new Date('2026-12-07T09:00:00Z');
const TEXT = 'How much do I earn on a sale? My sister asked too.';
const DRAFT = 'You get {{creator_share}} of each sale after sales tax and card fees.';

const keyring = (): Keyring =>
  parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS');

/**
 * Drafts of answers and the answers founders send (plan 11.3, P22), as the app role: what a founder
 * starts from, that an answer goes out with their decision and in no other way, once, and never to
 * someone who asked us to stop.
 */
describe('answers to questions (plan 11.3, P22)', () => {
  const db = useMigratedDatabase();
  const sealing = keyring();
  let app: postgres.Sql;
  let ada = '';
  let bo = '';
  let jobs: { name: string; payload: object }[] = [];
  let queueDown = false;
  const queue: TransactionalQueue = {
    send: async (name, { payload }, tx) => {
      if (queueDown) throw new Error('the queue is down');
      await tx`SELECT 1`;
      jobs.push({ name, payload });
      return randomUUID();
    },
  };

  beforeAll(async () => {
    app = postgres(db.url, {
      max: 6,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    const founder = async (name: string) => {
      const { userId } = await seedCreator(db.sql, name);
      await db.sql`INSERT INTO founders (user_id) VALUES (${userId})`;
      return userId;
    };
    ada = await founder('ada_f');
    bo = await founder('bo_f');
  });
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });
  beforeEach(() => {
    jobs = [];
    queueDown = false;
  });

  let people = 0;
  const lead = async (status = 'in_sequence') => {
    people += 1;
    const email = `person-${people}@streams.example`;
    const [row] = await db.sql<{ id: string }[]>`
      INSERT INTO leads (email, email_normalized, import_batch_id, mx_ok, status, form_date)
      VALUES (${email}, ${email}, ${randomUUID()}, true, ${status}, '2026-10-20') RETURNING id
    `;
    return { id: row?.id ?? '', email };
  };
  const store = async (
    sender: string,
    words: Partial<ReplyWords> = {},
    reply: Partial<IncomingReply> = {},
  ) => {
    const result = await storeReply(
      app,
      { queue, sealing },
      {
        providerMessageId: `test:${randomUUID()}`,
        sender,
        senderCheck: 'pass',
        words: {
          subject: 'RE: Re: About the revenue',
          text: TEXT,
          whole: false,
          attachments: 0,
          quotedFor: [],
          ...words,
        },
        automatic: null,
        receivedAt: WROTE,
        ...reply,
      },
      { requestId: 'req-1', now: WROTE },
    );
    if (result.status !== 'stored') throw new Error(result.status);
    jobs = [];
    return result.id;
  };
  const openItem = async (
    id: string,
    category: ReplyCategory = 'question',
    topics: ReplyTopic[] = ['earnings'],
  ) =>
    (
      await openQueueItem(app, {
        kind: 'reply',
        subject: `inbound_reply:${id}`,
        evidence: { why: 'They ask a question', category, topics },
        now: NOW,
      })
    ).id;
  /** A question from a lead, before the founders, with its draft asked for. */
  const question = async (words: Partial<ReplyWords> = {}) => {
    const person = await lead();
    const id = await store(person.email, words);
    const item = await openItem(id);
    await app.begin((tx) => askForDraft(tx, queue, id, { requestId: 'req-2', now: NOW }));
    jobs = [];
    return { id, item, email: person.email, leadId: person.id };
  };
  const said = (over: Partial<DraftWords> = {}): DraftWords => ({
    text: DRAFT,
    missing: '',
    doubt: null,
    problems: [],
    ...over,
  });
  const finish = (
    id: string,
    outcome: Exclude<ReplyDraftOutcome, 'waiting'>,
    words?: DraftWords,
    answerIds: string[] = [],
  ) => finishDraft(app, sealing, id, { outcome, ...(words ? { words } : {}), answerIds }, NOW);
  const start = async (id: string, founderId = ada, now = NOW, keys = sealing) => {
    const subject = `inbound_reply:${id}`;
    const found = await letterStart(
      { sql: app, sealing: keys },
      { kind: 'reply', subject },
      { id: founderId, now },
    );
    if (!found) throw new Error('nothing to start from');
    expect(found.decision).toBe('answer');
    return found.start;
  };
  const letter = (over: Partial<LetterToSend> = {}): LetterToSend => ({
    subject: 'Re: About the revenue',
    text: 'You get 30% of each sale after sales tax and card fees.',
    signature: 'Åsa',
    accepted: [],
    queue,
    sealing,
    requestId: 'req-3',
    ...over,
  });
  const send = (item: string, founderId = ada, over: Partial<LetterToSend> = {}, now = NOW) =>
    decideQueueItem(app, item, { founderId, decision: 'answer', letter: letter(over), now });
  const messagesTo = (email: string) =>
    db.sql<
      { id: string; kind: string; template_id: string; lead_id: string | null; recipient: string }[]
    >`SELECT id, kind, template_id, lead_id, recipient FROM messages WHERE recipient = ${email}`;
  const itemStatus = async (item: string) => {
    const [row] = await db.sql<{ status: string; resolution: string | null }[]>`
      SELECT status, resolution FROM founder_queue_items WHERE id = ${item}
    `;
    return row;
  };
  const evidence = (id: string, keys = sealing) =>
    liveEvidence({ sql: app, sealing: keys }, { kind: 'reply', subject: `inbound_reply:${id}` });

  describe('the draft', () => {
    it('is asked for once, with its job, or not at all', async () => {
      const person = await lead();
      const id = await store(person.email);
      const ask = () =>
        app.begin((tx) => askForDraft(tx, queue, id, { requestId: 'req-2', now: NOW }));
      queueDown = true;
      await expect(ask()).rejects.toThrow('the queue is down');
      expect(await draftState(app, id)).toBeNull();
      queueDown = false;
      await ask();
      await ask();
      expect(jobs).toEqual([{ name: REPLY_DRAFT_JOB, payload: { replyId: id } }]);
      expect(await draftState(app, id)).toEqual({ outcome: 'waiting', open: false });
      const item = await openItem(id);
      expect(await draftState(app, id)).toEqual({ outcome: 'waiting', open: true });
      await decideQueueItem(app, item, { founderId: ada, decision: 'done', now: NOW });
      expect(await draftState(app, id)).toEqual({ outcome: 'waiting', open: false });
    });

    it('is finished once, sealed, and never changed by a second job', async () => {
      const { id } = await question();
      expect(await finish(id, 'drafted', said())).toBe(true);
      expect(await finish(id, 'refused')).toBe(false);
      const [row] = await db.sql<{ outcome: string; body: string }[]>`
        SELECT outcome, encode(body_encrypted, 'escape') AS body FROM reply_drafts
        WHERE reply_id = ${id}
      `;
      expect(row?.outcome).toBe('drafted');
      expect(row?.body).not.toMatch(/sale|creator_share/);
    });

    it('is what the founder starts from, with where it comes from and what it leaves out', async () => {
      const bank = await Promise.all(
        ['How much do I earn?', 'What about tax?'].map(async (asked) => {
          const by = { founderId: ada, reason: null, now: NOW };
          const words = { question: asked, answer: DRAFT };
          const { id } = await saveBankDraft(app, { topic: 'earnings', ...words }, by);
          return approveBankAnswer(app, id, words, by);
        }),
      );
      const { id, email } = await question();
      expect(await start(id)).toEqual({
        to: email,
        // Theirs, with one "Re:", however many programs put one there.
        subject: 'Re: About the revenue',
        text: '',
        signature: '',
        notes: ['Claude is writing a draft. It shows up here when it’s ready.'],
        rejected: null,
        waiting: true,
        blocked: null,
        facts: { formDate: '2026-10-20', figures: null },
      });
      const ids = bank.map((answer) => answer.id).reverse();
      const words = said({ missing: 'Whether their sister can join', doubt: 'low_confidence' });
      await finish(id, 'drafted', words, ids);
      expect(await start(id)).toMatchObject({
        text: DRAFT,
        waiting: false,
        notes: [
          'Claude’s draft comes from “What about tax?”, “How much do I earn?” in the answer bank.',
          'Not in the answer bank: Whether their sister can join',
          'Claude is not sure of it.',
        ],
      });
      // With the keys gone, the founder still can write one.
      expect(await start(id, ada, NOW, keyring())).toMatchObject({
        subject: 'Re: Your email',
        text: '',
        notes: ['The draft cannot be opened with the keys we have.'],
        blocked: null,
      });
    });

    it.each<[Exclude<ReplyDraftOutcome, 'waiting' | 'drafted'>, DraftWords | undefined, string[]]>([
      [
        'not_covered',
        said({ text: '', missing: 'Whether we pay in crypto' }),
        [
          'No approved answer covers this, so there’s no draft.',
          'Not in the answer bank: Whether we pay in crypto',
        ],
      ],
      ['refused', undefined, ['Claude declined to write a draft.']],
      ['cut_off', undefined, ['Claude’s draft could not be read.']],
      ['unreadable', undefined, ['Claude’s draft could not be read.']],
      [
        'no_answers',
        undefined,
        ['No answer in the bank is approved yet, so there’s no draft. The bank is under Messages.'],
      ],
      ['unavailable', undefined, ['Claude could not be reached, so there’s no draft.']],
      ['not_needed', undefined, []],
    ])('says why there is none: %s', async (outcome, words, notes) => {
      const { id } = await question();
      await finish(id, outcome, words);
      expect(await start(id)).toMatchObject({ text: '', notes, rejected: null, waiting: false });
    });

    it('is shown and never used when it broke the rules for our emails', async () => {
      const { id } = await question();
      const problems = [{ kind: 'digit', found: '40' }];
      await finish(id, 'rejected', said({ text: 'You get 40% of it.', problems }));
      expect(await start(id)).toMatchObject({
        text: '',
        notes: ['Claude’s draft broke the rules for our emails, so it’s not used.'],
        rejected: { text: 'You get 40% of it.', problems },
      });
    });

    it('is asked for again once an answer is approved, while a founder still waits for it', async () => {
      await db.sql`UPDATE answer_bank SET status = 'retired' WHERE status = 'approved'`;
      await db.sql`UPDATE reply_drafts SET outcome = 'refused' WHERE outcome = 'no_answers'`;
      const waits = await question();
      const decided = await question();
      const other = await question();
      for (const { id } of [waits, decided]) await finish(id, 'no_answers');
      await finish(other.id, 'refused');
      await decideQueueItem(app, decided.item, { founderId: ada, decision: 'done', now: NOW });
      const revive = (now = NOW) => reviveDrafts(app, queue, { requestId: 'req-4', now });
      expect(await revive()).toEqual({ asked: 0, lost: 0 });

      const by = { founderId: ada, reason: null, now: NOW };
      const words = { question: 'How much?', answer: DRAFT };
      const { id: draft } = await saveBankDraft(app, { topic: 'earnings', ...words }, by);
      await approveBankAnswer(app, draft, words, by);
      queueDown = true;
      await expect(revive()).rejects.toThrow('the queue is down');
      queueDown = false;
      expect(await revive()).toEqual({ asked: 1, lost: 0 });
      expect(await revive()).toEqual({ asked: 0, lost: 0 });
      expect(jobs).toEqual([{ name: REPLY_DRAFT_JOB, payload: { replyId: waits.id } }]);
      expect((await start(waits.id)).waiting).toBe(true);
    });

    it('is given up when its job was lost', async () => {
      const { id } = await question();
      const revive = (hours: number) =>
        reviveDrafts(app, queue, {
          requestId: 'req-4',
          now: new Date(NOW.getTime() + hours * HOUR),
        });
      await db.sql`UPDATE reply_drafts SET outcome = 'unavailable', finished_at = now()
                   WHERE outcome = 'waiting' AND reply_id <> ${id}`;
      expect((await revive(REPLY_DRAFT_WINDOW_HOURS)).lost).toBe(0);
      expect((await revive(REPLY_DRAFT_WINDOW_HOURS + 1)).lost).toBe(1);
      expect((await start(id)).notes).toEqual([
        'Claude could not be reached, so there’s no draft.',
      ]);
    });
  });

  it('wait for a founder in a list, in the order of the queue, with how far the draft is', async () => {
    // What the tests before left open is no part of this.
    await db.sql`DELETE FROM founder_queue_items WHERE status = 'open'`;
    expect(await waitingAnswers(app, 5)).toEqual({ questions: [], total: 0 });
    const writing = await question();
    const ready = await question();
    await finish(ready.id, 'drafted', said());
    const none = await question();
    await finish(none.id, 'refused');
    // Filed as a question by a founder, so nobody said what it is about.
    const filed = await store((await lead()).email);
    await app.begin((tx) => questionToFounders(tx, { id: filed, classification: null }, NOW));
    await app.begin((tx) => askForDraft(tx, queue, filed, { requestId: 'req-2', now: NOW }));
    // No question, and one that was dealt with.
    await openItem(await store((await lead()).email), 'other');
    const done = await question();
    await decideQueueItem(app, done.item, { founderId: ada, decision: 'done', now: NOW });
    // The last to come but urgent, and a founder answers a legal matter without a draft.
    const { email } = await lead();
    const legal = { email, item: await openItem(await store(email), 'question', ['legal']) };

    const { questions, total } = await waitingAnswers(app, 4);
    expect(total).toBe(5);
    expect(questions).toEqual(
      [
        { asked: legal, topics: ['legal'], draft: 'none' },
        { asked: writing, topics: ['earnings'], draft: 'writing' },
        { asked: ready, topics: ['earnings'], draft: 'ready' },
        { asked: none, topics: ['earnings'], draft: 'none' },
      ].map(({ asked, ...how }) => ({
        ...{ itemId: asked.item, from: asked.email, at: WROTE, ...how },
      })),
    );
    expect((await waitingAnswers(app, 9)).questions[4]).toMatchObject({
      topics: [],
      draft: 'writing',
    });
  });

  describe('sending one', () => {
    it('goes out with the founder’s decision: the message, its job and the sealed words', async () => {
      const { id, item, email, leadId } = await question();
      expect(await send(item, ada, { accepted: ['digit'] })).toMatchObject({
        by: 'founder',
        decision: 'answer',
        founderEmail: 'ada_f@example.com',
      });
      const [message, ...more] = await messagesTo(email);
      expect(more).toEqual([]);
      expect(message).toMatchObject({
        kind: 'reply',
        template_id: 'reply.answer',
        lead_id: leadId,
      });
      expect(jobs).toEqual([{ name: MESSAGE_SEND_JOB, payload: { messageId: message?.id ?? '' } }]);
      const { subject, text, signature } = letter();
      expect(await answerMail(app, sealing, message?.id ?? '')).toEqual({
        subject,
        text,
        signature,
      });
      expect(await answerAskedAt(app, message?.id ?? '')).toEqual(WROTE);
      const [stored] = await db.sql<{ body: string; sent_by: string; signature: string }[]>`
        SELECT encode(body_encrypted, 'escape') AS body, sent_by, signature FROM reply_answers
        WHERE reply_id = ${id}
      `;
      expect(stored).toMatchObject({ sent_by: ada, signature: 'Åsa' });
      expect(stored?.body).not.toMatch(/sale|revenue/);

      // Nothing more is due on it, and it counted as a person's reply.
      expect((await getReply(app, id))?.done).toBe(true);
      const [engaged] = await db.sql<{ count: number }[]>`
        SELECT count(*)::int AS count FROM funnel_events
        WHERE event = 'lead.engaged' AND subject_id = ${leadId}
      `;
      expect(engaged?.count).toBe(1);
      // The audit log says who, and which message; never the words, nor whom they went to.
      const [audit] = await db.sql<{ actor: string; after: Record<string, unknown> }[]>`
        SELECT actor, after FROM audit_log WHERE entity = ${`founder_queue_item:${item}`}
      `;
      expect(audit).toEqual({
        actor: `founder:${ada}`,
        after: {
          status: 'resolved',
          kind: 'reply',
          subject: `inbound_reply:${id}`,
          decision: 'answer',
          message: message?.id,
          accepted: ['digit'],
        },
      });
      expect(JSON.stringify(audit)).not.toMatch(/streams\.example|30%/);
    });

    it('is remembered: the next letter is signed the same, and the item shows what went out', async () => {
      const { id, item, email } = await question();
      await send(item, bo, { signature: 'Bo' });
      const next = await question();
      expect((await start(next.id, bo)).signature).toBe('Bo');
      // An approval signs too: the last of either counts.
      await db.sql`
        INSERT INTO message_variants (step, slot, subject_template, preheader_template,
          body_template, status, signature, approved_by, approved_at)
        VALUES ('signed', 1, 'S', 'P', 'B', 'approved', 'Bosse', ${bo},
                ${new Date(NOW.getTime() + HOUR)})
      `;
      expect((await start(next.id, bo)).signature).toBe('Bosse');

      expect((await evidence(id)).at(-1)).toEqual({
        heading: 'What we answered',
        text: `${letter().text}\n\nBo`,
        rows: [
          { label: 'Subject', value: { text: 'Re: About the revenue' } },
          { label: 'Sent', value: { text: 'On its way' } },
        ],
      });
      expect((await evidence(id, keyring())).at(-1)?.text).toBe(
        'It cannot be opened with the keys we have.',
      );
      await db.sql`UPDATE messages SET sent_at = ${NOW} WHERE recipient = ${email}`;
      expect((await evidence(id)).at(-1)?.rows?.at(-1)?.value).toEqual({ at: NOW.toISOString() });
    });

    it.each([
      ['unsubscribed', 'Not sent: they asked us to stop first'],
      ['bounce', 'Not sent: their address does not work'],
      ['refused', 'Not sent: it failed on our side'],
    ])('says in the item when it never went out: %s', async (reason, says) => {
      const { id, item, email } = await question();
      await send(item);
      await db.sql`
        UPDATE messages SET cancelled_at = ${NOW}, cancel_reason = ${reason}
        WHERE recipient = ${email}
      `;
      expect((await evidence(id)).at(-1)?.rows?.at(-1)?.value).toEqual({ text: says });
    });

    it('goes to a lead at the address they gave us, however they spell it now', async () => {
      const [row] = await db.sql<{ id: string }[]>`
        INSERT INTO leads (email, email_normalized, import_batch_id, mx_ok)
        VALUES ('sam.plays@gmail.com', 'samplays@gmail.com', ${randomUUID()}, true) RETURNING id
      `;
      const id = await store('samplays+games@googlemail.com');
      const item = await openItem(id);
      expect((await start(id)).to).toBe('sam.plays@gmail.com');
      await send(item);
      expect(await messagesTo('sam.plays@gmail.com')).toMatchObject([{ lead_id: row?.id }]);
    });

    it('goes out once, whoever presses Send first', async () => {
      const { item, email } = await question();
      const both = await Promise.allSettled([send(item, ada), send(item, bo, { text: 'Mine.' })]);
      expect(both.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(both.find(({ status }) => status === 'rejected')).toMatchObject({
        reason: { code: 'already_decided', outcome: { decision: 'answer' } },
      });
      expect(await messagesTo(email)).toHaveLength(1);
      expect(jobs).toHaveLength(1);
      await expect(send(item)).rejects.toMatchObject({ code: 'already_decided' });
      expect(await messagesTo(email)).toHaveLength(1);
    });

    it('goes out once, whichever of its two items it is sent from', async () => {
      const { id, item, email } = await question();
      const reply = await getReply(app, id);
      if (!reply) throw new Error('no reply');
      await app.begin((tx) => questionToFounders(tx, reply, NOW));
      const [other] = await db.sql<{ id: string }[]>`
        SELECT id FROM founder_queue_items WHERE subject = ${`inbound_question:${id}`}
      `;
      await send(item);
      const again = send(other?.id ?? '', bo);
      await expect(again).rejects.toBeInstanceOf(DecisionRefused);
      await expect(again).rejects.toThrow('answered already');
      expect(await messagesTo(email)).toHaveLength(1);
      expect(await itemStatus(other?.id ?? '')).toEqual({ status: 'open', resolution: null });
    });

    it('leaves everything as it was when the job cannot be queued', async () => {
      const { id, item, email } = await question();
      queueDown = true;
      await expect(send(item)).rejects.toThrow('the queue is down');
      expect(await itemStatus(item)).toEqual({ status: 'open', resolution: null });
      expect(await messagesTo(email)).toEqual([]);
      expect((await getReply(app, id))?.done).toBe(true);
      queueDown = false;
      await send(item);
      expect(await messagesTo(email)).toHaveLength(1);
    });

    it('goes to a creator as well, and with the figures of their own ledger', async () => {
      const { creatorId } = await seedCreator(db.sql, 'asks_things');
      const id = await store('asks_things@example.com');
      const item = await openItem(id);
      const { facts, blocked } = await start(id);
      expect({ blocked, formDate: facts.formDate, figures: facts.figures !== null }).toEqual({
        blocked: null,
        formDate: null,
        figures: true,
      });
      await send(item);
      const [message] = await db.sql`
        SELECT creator_id, lead_id FROM messages WHERE recipient = 'asks_things@example.com'
      `;
      expect(message).toEqual({ creator_id: creatorId, lead_id: null });
    });

    it('needs a letter, which no other decision takes', async () => {
      const { item } = await question();
      const plain = { founderId: ada, now: NOW };
      await expect(
        decideQueueItem(app, item, { ...plain, decision: 'answer' }),
      ).rejects.toMatchObject({ code: 'letter_needed' });
      await expect(
        decideQueueItem(app, item, { ...plain, decision: 'done', letter: letter() }),
      ).rejects.toMatchObject({ code: 'letter_needed' });
      expect(await itemStatus(item)).toEqual({ status: 'open', resolution: null });
    });
  });

  describe('whom we may write to', () => {
    /** What the composer says, and that sending is refused with the same words and changes nothing. */
    const refused = async (at: { id: string; item: string; email: string }, says: RegExp) => {
      expect((await start(at.id)).blocked).toMatch(says);
      const sending = send(at.item);
      await expect(sending).rejects.toBeInstanceOf(DecisionRefused);
      await expect(sending).rejects.toThrow(says);
      expect(await itemStatus(at.item)).toEqual({ status: 'open', resolution: null });
      expect(await messagesTo(at.email)).toEqual([]);
      expect(jobs).toEqual([]);
      const [audit] = await db.sql<{ count: number }[]>`
        SELECT count(*)::int AS count FROM audit_log
        WHERE entity = ${`founder_queue_item:${at.item}`}
      `;
      expect(audit?.count).toBe(0);
    };

    it('nobody who asks us to stop in the same breath, whatever else they ask', async () => {
      const text = 'Unsubscribe me. Where did you get my address?';
      await refused(await question({ text }), /asked us to stop/);
      // Past what is read in a day, so filed as something else, and from a server whose clock is
      // ahead of ours: it looks newer than the stop it was stored with.
      const ahead = await question({ text });
      await db.sql`
        UPDATE inbound_replies
        SET model = 'sender_limit', classification = '{"category": "other"}', received_at = ${NOW}
        WHERE id = ${ahead.id}
      `;
      await refused(ahead, /asked us to stop/);
    });

    it('nobody whom the model, or a founder, understood to ask that', async () => {
      const sorted = await question({ text: 'I would rather you left me alone.' });
      await db.sql`
        UPDATE inbound_replies SET model = 'm', classification = ${db.sql.json({
          category: 'unsubscribe',
          question_topics: [],
          channel_urls: [],
          confidence: 'high',
          needs_human: false,
          summary: '',
        })} WHERE id = ${sorted.id}
      `;
      await refused(sorted, /asked us to stop/);
      const labelled = await question();
      await app.begin((tx) => labelReply(tx, labelled.id, 'unsubscribe'));
      await refused(labelled, /asked us to stop/);
    });

    it('nobody who has unsubscribed since, by link, by switch or by another email', async () => {
      const later = new Date(WROTE.getTime() + HOUR / 2);
      const byLink = await question();
      await unsubscribeAddress(app, byLink.email, { source: 'one_click', now: later });
      await refused(byLink, /asked us to stop/);

      const again = await question();
      const before = new Date(WROTE.getTime() - 24 * HOUR);
      await unsubscribeAddress(app, again.email, { source: 'one_click', now: before });
      expect((await start(again.id)).blocked).toBeNull();
      await store(again.email, { text: 'please stop emailing me' }, { receivedAt: later });
      await db.sql`
        UPDATE email_preferences SET updated_at = ${later} WHERE email_normalized = ${again.email}
      `;
      await refused(again, /asked us to stop/);
    });

    it('someone who unsubscribed before they asked us something', async () => {
      const { id, item, email } = await question();
      const before = new Date(WROTE.getTime() - HOUR);
      await unsubscribeAddress(app, email, { source: 'one_click', now: before });
      expect((await start(id)).blocked).toBeNull();
      await send(item);
      expect(await messagesTo(email)).toHaveLength(1);
    });

    it('nobody whose address bounces, who marked us as spam, or whom a founder stopped', async () => {
      for (const [reason, says] of [
        ['bounce', /bounces/],
        ['complaint', /marked an email of ours as spam/],
        ['manual', /A founder stopped our emails/],
      ] as const) {
        const at = await question();
        await app`
          INSERT INTO suppressions (email_normalized, reason, source, created_at)
          VALUES (${at.email}, ${reason}, 'test', ${NOW})
        `;
        await refused(at, says);
      }
    });

    it('nobody we do not know, whom a founder answers from their own mailbox', async () => {
      const email = 'editor@paper.example';
      const id = await store(email);
      await refused({ id, email, item: await openItem(id) }, /don’t know this address/);
    });

    it('someone who switched our lead emails off and still asks', async () => {
      const { item, email } = await question();
      const off = { lead_mail: false, nudges: false, recaps: false };
      await saveEmailPreferences(app, email, off, NOW);
      await send(item);
      expect(await messagesTo(email)).toHaveLength(1);
    });
  });

  describe('a founder who files a reply as a question', () => {
    const topicsOf = async (id: string) => {
      const [row] = await db.sql<{ topics: string[]; urgent: boolean }[]>`
        SELECT evidence->'topics' AS topics, urgent FROM founder_queue_items
        WHERE subject = ${`inbound_question:${id}`}
      `;
      return row;
    };

    it('gets it back once, to answer it from', async () => {
      const person = await lead();
      const id = await store(person.email);
      const topics: ReplyTopic[] = ['legal', 'earnings'];
      await db.sql`
        UPDATE inbound_replies SET model = 'm', classification = ${db.sql.json({
          category: 'other',
          question_topics: topics,
          channel_urls: [],
          confidence: 'low',
          needs_human: true,
          summary: '',
        })} WHERE id = ${id}
      `;
      const first = await openItem(id, 'other');
      expect(await getReply(app, id)).toMatchObject({ done: true, founderId: null });
      await decideQueueItem(app, first, {
        founderId: ada,
        decision: 'sort',
        choice: 'question',
        now: NOW,
      });
      expect(await getReply(app, id)).toMatchObject({ done: false, founderId: ada });
      for (let i = 0; i < 2; i += 1) {
        await app.begin(async (tx) => {
          const reply = await getReply(tx, id);
          if (!reply) throw new Error('no reply');
          await askForDraft(tx, queue, id, { requestId: 'req-5', now: NOW });
          await questionToFounders(tx, reply, NOW);
          await settleReply(tx, id, NOW);
        });
      }
      // A founder has read the legal part of it: it is no news again.
      expect(await topicsOf(id)).toEqual({ topics: ['earnings'], urgent: false });
      expect(jobs).toEqual([{ name: REPLY_DRAFT_JOB, payload: { replyId: id } }]);
      const [second] = await db.sql<{ id: string }[]>`
        SELECT id FROM founder_queue_items WHERE subject = ${`inbound_question:${id}`}
      `;
      expect(await draftState(app, id)).toEqual({ outcome: 'waiting', open: true });

      // It is a question already: filing it as one again would lose it.
      const again = decideQueueItem(app, second?.id ?? '', {
        founderId: bo,
        decision: 'sort',
        choice: 'question',
        now: NOW,
      });
      await expect(again).rejects.toBeInstanceOf(DecisionRefused);
      expect(await itemStatus(second?.id ?? '')).toEqual({ status: 'open', resolution: null });

      await send(second?.id ?? '', bo);
      expect(await messagesTo(person.email)).toHaveLength(1);
      expect(await getReply(app, id)).toMatchObject({ done: true, founderId: bo });
    });
  });

  describe('what the database refuses, whatever the app asks for (migration 0063)', () => {
    const refusal = 'an answer goes out only when a founder sends it';
    const message = (
      tx: postgres.TransactionSql,
      at: { email: string; leadId: string },
      over: { recipient?: string; leadId?: string } = {},
    ) =>
      queueMessage(tx, queue, {
        kind: 'answer',
        recipient: at.email,
        leadId: at.leadId,
        templateId: 'reply.answer',
        idempotencyKey: `test:${randomUUID()}`,
        requestId: 'req-6',
        ...over,
      });
    /** The rest of what `sendAnswer` writes, for a message that no decision goes with. */
    const answerRow = (
      tx: postgres.TransactionSql,
      at: { id: string; item: string },
      messageId: string,
      sentBy = ada,
    ) => tx`
      INSERT INTO reply_answers (reply_id, queue_item_id, message_id, body_encrypted,
                                 body_key_version, signature, sent_by, created_at)
      VALUES (${at.id}, ${at.item}, ${messageId}, ${Buffer.alloc(29)}, 1, 'Ada', ${sentBy}, ${NOW})
    `;

    it('a message of this kind that no founder decided', async () => {
      const at = await question();
      await expect(app.begin((tx) => message(tx, at))).rejects.toThrow(refusal);
      // Not with an answer beside it either, while its item is open or decided some other way.
      const written = async (tx: postgres.TransactionSql) => {
        const { id } = await message(tx, at);
        await answerRow(tx, at, id);
      };
      await expect(app.begin(written)).rejects.toThrow(refusal);
      await decideQueueItem(app, at.item, { founderId: ada, decision: 'done', now: NOW });
      await expect(app.begin(written)).rejects.toThrow(refusal);
      expect(await messagesTo(at.email)).toEqual([]);
    });

    it('an answer sent to anyone but the person who asked, or under another founder’s name', async () => {
      const at = await question();
      const other = await lead();
      const decide = (then: (tx: postgres.TransactionSql) => Promise<unknown>) =>
        app.begin(async (tx) => {
          await tx`
            INSERT INTO audit_log (actor, action, entity, after, at)
            VALUES (${`founder:${ada}`}, 'founder_queue.decide',
                    ${`founder_queue_item:${at.item}`}, '{}', ${NOW})
          `;
          await tx`
            UPDATE founder_queue_items
            SET status = 'resolved', resolution = 'answer', resolved_by = ${ada},
                resolved_at = ${NOW}
            WHERE id = ${at.item}
          `;
          await then(tx);
        });
      const cases: [{ recipient?: string; leadId?: string }, string][] = [
        [{ recipient: other.email, leadId: other.id }, ada],
        [{}, bo],
      ];
      for (const [over, sentBy] of cases) {
        await expect(
          decide(async (tx) => answerRow(tx, at, (await message(tx, at, over)).id, sentBy)),
        ).rejects.toThrow(refusal);
      }
      expect(await itemStatus(at.item)).toEqual({ status: 'open', resolution: null });
      // The same with everything right goes through.
      await decide(async (tx) => answerRow(tx, at, (await message(tx, at)).id));
      expect(await messagesTo(at.email)).toHaveLength(1);
    });

    it('changing or deleting an answer that was sent, and a draft without its reply', async () => {
      const { id, item } = await question();
      await send(item);
      await expect(
        app`UPDATE reply_answers SET signature = 'Eve' WHERE reply_id = ${id}`,
      ).rejects.toThrow('permission denied');
      await expect(app`DELETE FROM reply_answers WHERE reply_id = ${id}`).rejects.toThrow(
        'permission denied',
      );
      await expect(app`DELETE FROM reply_drafts WHERE reply_id = ${id}`).rejects.toThrow(
        'permission denied',
      );
      await expect(
        app`INSERT INTO reply_drafts (reply_id, asked_at, outcome) VALUES (${id}, now(), 'refused')`,
      ).rejects.toThrow('permission denied');
    });

    it('keeps neither the draft nor the answer longer than the reply', async () => {
      const { id, item } = await question();
      await finish(id, 'drafted', said());
      await send(item);
      await db.sql`DELETE FROM inbound_replies WHERE id = ${id}`;
      const [left] = await db.sql<{ drafts: number; answers: number }[]>`
        SELECT (SELECT count(*)::int FROM reply_drafts WHERE reply_id = ${id}) AS drafts,
               (SELECT count(*)::int FROM reply_answers WHERE reply_id = ${id}) AS answers
      `;
      expect(left).toEqual({ drafts: 0, answers: 0 });
      // The item stays, and says so.
      expect((await evidence(id)).length).toBeGreaterThan(0);
      expect(
        await letterStart(
          { sql: app, sealing },
          { kind: 'reply', subject: `inbound_reply:${id}` },
          { id: ada, now: NOW },
        ),
      ).toBeNull();
    });
  });
});
