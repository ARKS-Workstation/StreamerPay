import { randomUUID } from 'node:crypto';

import { ASSISTANT } from '@sp/config';
import { generateKeyEntry, parseKeyring } from '@sp/domain';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  askAssistant,
  ASSISTANT_REFUND,
  assistantCost,
  assistantOrders,
  assistantRefund,
  assistantSpent,
  assistantTalk,
  endAssistantQuestion,
  forgetAssistantCosts,
  type AskedAssistant,
} from './assistant';
import { closeAccount } from './closing';
import { seedOrder } from './fixtures';
import { decideQueueItem, openQueueItems } from './founder-queue';
import {
  askForRefund,
  confirmRefund,
  followRequests,
  refundStanding,
  requestReview,
} from './refund-requests';
import { getSupportThread } from './support';
import { asApp, seedCreator, someoneWaits, useMigratedDatabase } from './test-helpers';

const NOW = new Date('2027-03-10T12:00:00Z');
const later = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);
const day = (n: number) => new Date(NOW.getTime() + n * 86_400_000);
const CENT = 1_000_000n;

describe('conversations with the AI assistant (plan 14.1, T66)', () => {
  const db = useMigratedDatabase();
  const sealing = parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS');
  let app: postgres.Sql;
  beforeAll(() => {
    app = postgres(db.url, {
      ...{ max: 8, connection: { options: '-c role=sp_app' }, onnotice: () => undefined },
    });
  });
  afterAll(() => app.end({ timeout: 5 }));
  beforeEach(async () => {
    await db.sql`DELETE FROM support_threads`;
    await db.sql`DELETE FROM assistant_costs`;
  });

  let people = 0;
  const person = async () => {
    people += 1;
    return (await seedCreator(db.sql, `asker_${people}`)).userId;
  };
  const ask = (
    userId: string,
    text = 'How do I get a refund?',
    more: { threadId?: string | null; key?: string } = {},
    now = NOW,
  ) =>
    askAssistant(
      app,
      sealing,
      { ...{ userId, text, threadId: null, key: randomUUID() }, ...more },
      now,
    );
  /** A question that the model gets to answer. */
  const asked = async (...given: Parameters<typeof ask>) => {
    const result = await ask(...given);
    if (result.status !== 'ask') throw new Error(result.status);
    return result;
  };
  const answer = (
    questionId: string,
    { text = 'Ask in your library.', cost = 2n * CENT, now = later(8) } = {},
  ) =>
    endAssistantQuestion(app, sealing, questionId, {
      ...{ answer: text, sections: ['refunds#how-to-ask'], flow: 'refund', requests: 2, cost, now },
    });
  const last = (result: AskedAssistant) =>
    result.status === 'refused' ? null : result.talk.turns.at(-1);

  it('keeps each question and answer sealed, in a thread that waits for nobody', async () => {
    const maya = await person();
    const first = await asked(maya);
    expect(first.talk.turns).toEqual([{ question: 'How do I get a refund?', state: 'waiting' }]);
    const talk = await answer(first.questionId);
    expect(talk).toEqual({
      ...{ threadId: first.talk.threadId, topic: null, about: null },
      turns: [
        {
          ...{ question: 'How do I get a refund?', state: 'answered' },
          ...{ answer: 'Ask in your library.', sections: ['refunds#how-to-ask'], flow: 'refund' },
        },
      ],
    });
    const { threadId } = first.talk;
    const second = await asked(maya, 'And how long does it take?', { threadId }, later(60));
    expect(second.talk).toMatchObject({
      threadId,
      turns: [{ state: 'answered' }, { state: 'waiting' }],
    });
    expect(await getSupportThread(app, threadId)).toMatchObject({
      ...{ userId: maya, began: 'assistant', status: 'open', topic: 'other', waitingSince: null },
    });
    expect((await openQueueItems(app)).total).toBe(0);
    const rows = await db.sql<{ body_encrypted: Buffer }[]>`
      SELECT * FROM support_messages WHERE thread_id = ${threadId}
    `;
    for (const { body_encrypted: sealed } of rows) {
      expect(sealed.toString('latin1')).not.toMatch(/refund|library|long/);
    }
    // It is theirs to read again, and nobody else's.
    expect(await assistantTalk(app, sealing, { userId: maya, threadId })).toMatchObject({
      threadId,
    });
    const bo = await person();
    expect(await assistantTalk(app, sealing, { userId: bo, threadId })).toBeNull();
    expect(await ask(bo, 'Hm?', { threadId })).toEqual({ status: 'refused' });
    expect(await ask(bo, 'Hm?', { threadId: randomUUID() })).toEqual({ status: 'refused' });
  });

  it('takes a question that is sent twice as one', async () => {
    const maya = await person();
    const key = randomUUID();
    const [first, second] = await Promise.all([ask(maya, 'Hi', { key }), ask(maya, 'Hi', { key })]);
    // One of them goes to the model; the other says that it is on its way.
    expect([first.status, second.status].sort()).toEqual(['ask', 'ended']);
    const waits = [first, second].find(({ status }) => status === 'ended');
    expect(waits && last(waits)).toEqual({ question: 'Hi', state: 'waiting' });
    const { questionId } =
      first.status === 'ask' ? first : (second as typeof first & { questionId: string });
    await answer(questionId);
    expect(last(await ask(maya, 'Hi', { key }, later(20)))).toMatchObject({ state: 'answered' });
    expect(await ask(await person(), 'Hi', { key })).toEqual({ status: 'refused' });
    const [count] = await db.sql`SELECT count(*)::int AS n FROM assistant_questions`;
    expect(count).toEqual({ n: 1 });
  });

  it('gives a question up that no answer came to, and nothing that comes later changes that', async () => {
    const maya = await person();
    const key = randomUUID();
    const { questionId } = await asked(maya, 'Hello?', { key });
    expect(last(await ask(maya, 'Hello?', { key }, later(ASSISTANT.seconds)))).toMatchObject({
      state: 'waiting',
    });
    const given = { question: 'Hello?', state: 'handed_over', reason: 'no_answer' };
    expect(last(await ask(maya, 'Hello?', { key }, later(3 * ASSISTANT.seconds)))).toEqual(given);
    // The model may have answered, and nobody is left to say what that cost.
    expect(await assistantSpent(app, NOW)).toBe(5);
    expect((await answer(questionId))?.turns).toEqual([given]);
    const [count] = await db.sql`SELECT count(*)::int AS n FROM support_messages`;
    expect(count).toEqual({ n: 1 });
  });

  it('writes down what a person has to answer, and never asks the model', async () => {
    const maya = await person();
    const result = await ask(maya, 'My lawyer will call you');
    expect(result.status).toBe('ended');
    expect(await assistantSpent(app, NOW)).toBe(0);
    expect(last(result)).toEqual({
      ...{ question: 'My lawyer will call you', state: 'handed_over', reason: 'law' },
    });
    const { questionId } = await asked(maya, 'Do you sell keys?');
    const handed = await endAssistantQuestion(app, sealing, questionId, {
      ...{ reason: 'not_covered', requests: 1, cost: CENT, now: later(5) },
    });
    expect(handed?.turns.at(-1)).toEqual({
      ...{ question: 'Do you sell keys?', state: 'handed_over', reason: 'not_covered' },
    });
  });

  it('stops at the end of a conversation, of a day, and of what one person may cost', async () => {
    const maya = await person();
    const { talk } = await asked(maya);
    const { threadId } = talk;
    for (let n = 1; n < ASSISTANT.questions; n += 1) {
      await answer((await asked(maya, `Question ${n}`, { threadId })).questionId, { cost: 1n });
    }
    const full = { state: 'handed_over', reason: 'limit' };
    expect(last(await ask(maya, 'One more', { threadId }))).toMatchObject(full);
    // A new conversation goes on, up to the day's end.
    for (let n = ASSISTANT.questions + 1; n < ASSISTANT.questionsADay; n += 1) {
      await answer((await asked(maya, `Question ${n}`)).questionId, { cost: 1n });
    }
    expect(last(await ask(maya, 'And one'))).toMatchObject(full);
    expect(await ask(maya, 'Tomorrow', {}, day(1.01))).toMatchObject({ status: 'ask' });
    expect(await ask(await person())).toMatchObject({ status: 'ask' });

    // By what the answers cost.
    const bo = await person();
    const cost = (BigInt(ASSISTANT.centsADay.person) * CENT) / 2n;
    await answer((await asked(bo)).questionId, { cost });
    await answer((await asked(bo)).questionId, { cost: cost - 1n });
    const { questionId } = await asked(bo);
    // What is on its way counts too, before anybody knows what it costs.
    expect(last(await ask(bo))).toMatchObject(full);
    await answer(questionId, { cost: 0n });
    expect(await ask(bo)).toMatchObject({ status: 'ask' });
  });

  it('stops for everybody when the day has cost enough', async () => {
    const most = BigInt(ASSISTANT.centsADay.everybody) * CENT;
    await answer((await asked(await person())).questionId, { cost: most - 6n * CENT });
    expect(await assistantSpent(app, NOW)).toBe(ASSISTANT.centsADay.everybody - 6);
    // Ten at once: as many as there is room for go to the model, and no more.
    const crowd = await Promise.all(Array.from({ length: 10 }, () => person()));
    const results = await Promise.all(crowd.map((userId) => ask(userId)));
    expect(results.filter(({ status }) => status === 'ask')).toHaveLength(2);
    expect(await assistantSpent(app, day(1.01))).toBe(0);
  });

  it('counts a call that was given up for no less than an answer costs', async () => {
    const end = async (cost: bigint, atLeast: boolean) => {
      await db.sql`DELETE FROM assistant_costs`;
      const { questionId } = await asked(await person());
      const how = { reason: 'no_answer', requests: 1, cost, atLeast, now: later(45) } as const;
      await endAssistantQuestion(app, sealing, questionId, how);
      return assistantSpent(app, NOW);
    };
    expect(await end(2n * CENT, true)).toBe(5);
    expect(await end(7n * CENT, true)).toBe(7);
    // The API was not there: that costs nothing, and must not use up the day.
    expect(await end(0n, false)).toBe(0);
  });

  it('keeps what was spent when whoever asked deletes their account', async () => {
    const maya = await person();
    await answer((await asked(maya)).questionId, { cost: 40n * CENT });
    await asked(maya, 'And now?');
    await closeAccount(app, { userId: maya, scope: 'account', now: later(20) });
    const [left] = await db.sql`SELECT count(*)::int AS n FROM assistant_questions`;
    expect(left).toEqual({ n: 0 });
    expect(await assistantSpent(app, later(30))).toBe(45);
    // Nothing in it says who it was, and it goes when no limit asks for it any more.
    const old = { before: day(-1), limit: 1 };
    expect(await forgetAssistantCosts(app, old)).toBe(0);
    expect(await forgetAssistantCosts(app, { ...old, before: day(1) })).toBe(1);
    expect(await forgetAssistantCosts(app, { ...old, before: day(1) })).toBe(1);
    expect(await assistantSpent(app, later(30))).toBe(0);
    await expect(
      asApp(db.sql, (tx) => tx`UPDATE assistant_costs SET asked_at = now()`),
    ).rejects.toThrow(/permission denied/);
  });

  it('ends when it was handed over, or its account is closed', async () => {
    const maya = await person();
    const { talk } = await asked(maya);
    const { threadId } = talk;
    await db.sql`
      UPDATE support_threads SET status = 'escalated', waiting_since = ${NOW} WHERE id = ${threadId}
    `;
    expect(await ask(maya, 'More', { threadId })).toEqual({ status: 'refused' });
    await db.sql`UPDATE users SET deleted_at = now() WHERE id = ${maya}`;
    expect(await ask(maya)).toEqual({ status: 'refused' });
  });

  it('waits for an account that is being closed, and then writes nothing for it', async () => {
    const maya = await person();
    let result: Promise<AskedAssistant> | undefined;
    await db.sql.begin(async (tx) => {
      await tx`UPDATE users SET deleted_at = now() WHERE id = ${maya}`;
      result = ask(maya);
      await someoneWaits(db.sql);
    });
    expect(await result).toEqual({ status: 'refused' });
  });

  it('counts money in whole millionths of a cent', () => {
    // The first question of the day writes the instructions to the cache, the next ones read them.
    const usage = { input_tokens: 300, output_tokens: 500 };
    expect(
      assistantCost({ ...usage, cache_creation_input_tokens: 12_000, cache_read_input_tokens: 0 }),
    ).toBe(7_120_000n);
    expect(
      assistantCost({ ...usage, cache_creation_input_tokens: 0, cache_read_input_tokens: 12_000 }),
    ).toBe(1_360_000n);
  });

  it('lets the app change nothing of what was asked, or remove it', async () => {
    const { questionId } = await asked(await person());
    for (const change of [
      (tx: postgres.TransactionSql) => tx`UPDATE assistant_questions SET asked_at = now()`,
      (tx: postgres.TransactionSql) => tx`DELETE FROM assistant_questions`,
    ]) {
      await expect(asApp(db.sql, change)).rejects.toThrow(/permission denied/);
    }
    // An answer without words, or a hand-over without a reason, is neither.
    for (const outcome of ['answered', 'handed_over']) {
      await expect(
        db.sql`
          UPDATE assistant_questions SET outcome = ${outcome}, ended_at = now()
          WHERE message_id = ${questionId}
        `,
      ).rejects.toThrow(/violates check constraint/);
    }
  });

  describe('what it may look up', () => {
    const orders = (userId: string) => assistantOrders(app, userId, NOW);

    it('is what they bought, the newest first, and nobody else’s', async () => {
      const mine = await seedOrder(db.sql, { buyer: { email: 'mine@buyer.test' }, at: day(-30) });
      const buyer = { userId: mine.buyerUserId };
      await seedOrder(db.sql, { buyer: { email: 'other@buyer.test' }, at: day(-1) });
      await seedOrder(db.sql, { buyer, game: 'cozy', status: 'refunded', at: day(-9) });
      await seedOrder(db.sql, { buyer, game: 'szr', status: 'expired', at: day(-0.5) });
      await seedOrder(db.sql, { buyer, game: 'szr', status: 'expired', at: day(-3) });
      expect(await orders(mine.buyerUserId)).toEqual([
        {
          ...{ id: expect.any(String) as string, game: 'SZR racing', at: day(-0.5) },
          ...{ state: 'not paid: the checkout ended, and nothing was charged', refunded: false },
        },
        {
          ...{ id: expect.any(String) as string, game: 'Cozy platformer', at: day(-9) },
          ...{ state: 'refunded in full', refunded: true },
        },
        { id: mine.orderId, game: 'Horror game', at: day(-30), state: 'paid', refunded: false },
      ]);
    });

    it('says how far a refund is', async () => {
      const { orderId, buyerUserId } = await seedOrder(db.sql, { at: day(-2) });
      for (const [path, status, said] of [
        ['review', 'requested', /^paid, and a refund was asked for, and is not decided yet$/],
        ['self_serve', 'requested', /a refund was asked for, and waits for them to go on with it$/],
        ['review', 'pending', /on its way to the bank$/],
        ['review', 'failed', /the bank did not accept it$/],
        ['review', 'declined', /^paid$/],
      ] as const) {
        await db.sql`DELETE FROM refunds WHERE order_id = ${orderId}`;
        await db.sql`
          INSERT INTO refunds (order_id, amount_cents, path, status, created_at)
          VALUES (${orderId}, 2999, ${path}, ${status}, ${day(-1)})
        `;
        const [order] = await orders(buyerUserId);
        expect(order?.state, status).toMatch(said);
        // Only money that is on its way may be spoken of as if it were there.
        expect(order?.refunded, status).toBe(status === 'pending');
      }
    });

    it('is what the refund rules say, without the country, the playtime or the price', async () => {
      const said = async (order: Parameters<typeof seedOrder>[1], country = 'US') => {
        const { orderId, buyerUserId: userId } = await seedOrder(db.sql, order);
        await db.sql`UPDATE orders SET tax_country = ${country} WHERE id = ${orderId}`;
        return assistantRefund(app, { userId, orderId, timeZone: 'UTC' }, NOW);
      };
      const within = await said({ at: day(-3) });
      expect(within).toEqual({
        ...{ refundable: true, said: expect.stringMatching(/^Within the limits now\./) as string },
      });
      // By law or by our own rule: which of them would say where they live.
      expect(await said({ at: day(-3) }, 'SE')).toEqual(within);
      expect(await said({ at: day(-20) })).toEqual({
        refundable: false,
        said: expect.stringMatching(
          /^Past the limits: too long ago\..*a person decides\.$/,
        ) as string,
      });
      expect(await said({ at: day(-3), status: 'disputed' })).toMatchObject({ refundable: false });
      const nobody = { userId: randomUUID(), orderId: randomUUID(), timeZone: null };
      expect(await assistantRefund(app, nobody, NOW)).toMatchObject({ refundable: false });
      expect(JSON.stringify(within)).not.toMatch(/\d/);
    });

    it('is how a refund stands that they have asked for, as their library says it', async () => {
      const bought = async (paid: number) => {
        const { orderId, buyerUserId: userId } = await seedOrder(db.sql, { at: day(paid) });
        return { userId, orderId, timeZone: 'UTC' };
      };
      const said = (asking: Awaited<ReturnType<typeof bought>>) =>
        assistantRefund(app, asking, NOW);

      // Asked for on day 13, and it is day 15: their day counts, and they only have to confirm.
      const inTime = await bought(-15);
      expect(await askForRefund(app, inTime, day(-2))).toMatchObject({ answer: 'refund' });
      expect(await said(inTime)).toEqual({
        ...{ refundable: true, said: expect.stringMatching(/in time.*have to confirm/) as string },
      });

      const silent = await bought(-15);
      await db.sql`
        INSERT INTO licence_tokens (jti, kid, entitlement_id, install_id, issued_at, expires_at)
        SELECT gen_random_uuid(), 'k', id, gen_random_uuid(), ${day(-15)}, ${day(15)}
        FROM entitlements WHERE order_id = ${silent.orderId}
      `;
      expect(await askForRefund(app, silent, day(-1.5))).toMatchObject({ answer: 'sync' });
      expect(await said(silent)).toEqual({
        refundable: false,
        said: expect.stringMatching(
          /^They asked for it in time\. It waits for a computer/,
        ) as string,
      });

      // A person has it, long after the days of our own rule are over.
      const words = { path: 'not_working', message: 'It crashes.', withDetails: false } as const;
      const withUs = await bought(-60);
      await requestReview(app, { ...withUs, ...words }, day(-1));
      expect(await said(withUs)).toEqual({
        refundable: false,
        said: expect.stringMatching(/a person looks at it now.*do not have to ask again/) as string,
      });

      // Our job is about to hand this one to a person, who lacks playtime for it.
      const handedOver = await bought(-15);
      await db.sql`
        INSERT INTO licence_tokens (jti, kid, entitlement_id, install_id, issued_at, expires_at)
        SELECT gen_random_uuid(), 'k', id, gen_random_uuid(), ${day(-15)}, ${day(15)}
        FROM entitlements WHERE order_id = ${handedOver.orderId}
      `;
      expect(await askForRefund(app, handedOver, day(-2))).toMatchObject({ answer: 'sync' });
      expect(await said(handedOver)).toEqual({ refundable: false, said: ASSISTANT_REFUND.with_us });
      // The person has said no since, and nobody looks at anything before they ask again.
      await followRequests(app, day(0));
      const [item] = (await openQueueItems(app)).items.filter(
        ({ kind, evidence }) =>
          kind === 'review_refund' && JSON.stringify(evidence).includes(handedOver.orderId),
      );
      const founder = await person();
      await db.sql`INSERT INTO founders (user_id) VALUES (${founder})`;
      await decideQueueItem(app, item?.id ?? '', {
        ...{ founderId: founder, decision: 'decline', reason: 'It starts here.', now: NOW },
      });
      expect(await refundStanding(app, handedOver, later(60))).toMatchObject({
        ...{ stands: 'with_buyer', askedAt: day(-2), answer: 'review', waits: false },
      });
      expect(await said(handedOver)).toEqual({ refundable: false, said: ASSISTANT_REFUND.review });

      // Approved, and still on its way: the order says "paid" until the money is there.
      const onItsWay = await bought(-2);
      await confirmRefund(app, onItsWay, day(-1));
      expect(await said(onItsWay)).toEqual({
        ...{ refundable: false, said: expect.stringMatching(/on its way back/) as string },
      });
      // Nobody else hears of any of it.
      const stranger = { ...inTime, userId: withUs.userId };
      expect(await said(stranger)).toEqual({ refundable: false, said: ASSISTANT_REFUND.none });
    });
  });
});
