import { randomUUID } from 'node:crypto';

import { ASSISTANT } from '@sp/config';
import {
  askAssistant,
  decideQueueItem,
  endAssistantQuestion,
  getSupportThread,
  openQueueItems,
  sendSupportRequest,
  SUPPORT_TEMPLATE_ID,
  type SupportRequest,
} from '@sp/db';
import { seedOrder } from '@sp/db/fixtures';
import { fixtureInbox } from '@sp/integrations';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { takeReplies } from './replies';
import {
  ASSISTANT_LIMIT_ALERT,
  remindOfAssistant,
  remindOfSupport,
  SUPPORT_WAITING_ALERT,
} from './support';
import { useShop } from './test-shop';

const SERVER = 'mx.streamerpay.example';
const TEXT = 'It stops at the menu.\n\nWindows 11, <b>GTX 1060</b> & 16 GB.';

/**
 * Support as the worker sees it (plan 14.1, M2.28): an email comes in, a founder answers, and the
 * answer goes out and finds its way back when it is answered.
 */
describe('support in the worker (M2.28)', () => {
  const shop = useShop();
  let founder = '';
  beforeAll(async () => {
    const [user] = await shop.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES ('ada@owner.test', 'ada@owner.test')
      RETURNING id
    `;
    founder = user?.id ?? '';
    await shop.sql`INSERT INTO founders (user_id) VALUES (${founder})`;
  });
  beforeEach(async () => {
    shop.outbox.clear();
    shop.alerts.length = 0;
    shop.logged.length = 0;
    shop.now = new Date('2027-03-02T10:00:00Z');
  });

  let people = 0;
  const buyer = async () => {
    people += 1;
    const email = `support-${people}@buyer.test`;
    const order = await seedOrder(shop.sql, { buyer: { email }, at: shop.now });
    return { ...order, email };
  };
  const write = async (
    { buyerUserId, orderId }: Awaited<ReturnType<typeof buyer>>,
    more: Partial<SupportRequest> = {},
  ) => {
    const sent = await sendSupportRequest(
      shop.app,
      shop.mail.sealing,
      {
        ...{ userId: buyerUserId, topic: 'not_working', about: orderId, text: TEXT },
        ...{ withDetails: false, key: randomUUID(), ...more },
      },
      shop.now,
    );
    if (sent.status !== 'sent') throw new Error(sent.status);
    return sent;
  };
  const answer = async (thread: { threadId: string; reference: string }, text: string) => {
    const { items } = await openQueueItems(shop.app, { limit: 1000 });
    const item = items.find(({ subject }) => subject === `support_thread:${thread.threadId}`);
    await decideQueueItem(shop.app, item?.id ?? '', {
      ...{ founderId: founder, decision: 'answer', now: shop.now },
      letter: {
        ...{ subject: `The game doesn’t work (#${thread.reference})`, text, signature: 'Ada' },
        ...{ accepted: [], queue: shop.deps.queue, sealing: shop.mail.sealing },
        requestId: 'request',
      },
    });
  };
  const takeIn = (raw: string) =>
    takeReplies(
      {
        sql: shop.app,
        source: fixtureInbox({ one: { raw, receivedAt: shop.now } }, { server: SERVER }),
        queue: shop.deps.queue,
        sealing: shop.mail.sealing,
        ownDomains: ['mail.streamerpay.example'],
        clock: () => shop.now,
      },
      shop.context,
    );

  it('sends a founder’s answer over what it answers, and nothing that can be unsubscribed', async () => {
    const maya = await buyer();
    const thread = await write(maya);
    await answer(
      thread,
      'Please update the driver.\n\nMore: https://streamerpay.example/help/refunds',
    );
    expect(await shop.post()).toEqual([
      { status: 'sent', providerId: expect.any(String) as string },
    ]);
    const [mail, ...more] = shop.outbox.sent;
    expect(more).toEqual([]);
    expect(mail).toMatchObject({
      to: maya.email,
      from: 'StreamerPay <hello@mail.streamerpay.example>',
      subject: `The game doesn’t work (#${thread.reference})`,
      headers: {},
    });
    expect(mail?.text).toContain('Please update the driver.');
    expect(mail?.text).toContain('Ada\n');
    expect(mail?.text).toContain('It stops at the menu.\n\nWindows 11, <b>GTX 1060</b> & 16 GB.');
    expect(mail?.text).not.toMatch(/unsubscribe/i);
    // Their words are text in the HTML too, and only our own link can be pressed.
    expect(mail?.html).toContain('&lt;b&gt;GTX 1060&lt;/b&gt;');
    expect([...(mail?.html ?? '').matchAll(/href="([^"]+)"/g)].map(([, href]) => href)).toEqual([
      'https://streamerpay.example/help/refunds',
    ]);
  });

  it('takes the reply to an answer into the conversation, with a word of neither in the log', async () => {
    const maya = await buyer();
    const thread = await write(maya);
    await answer(thread, 'Please update the driver.');
    await shop.post();
    const subject = shop.outbox.sent[0]?.subject ?? '';
    shop.later(1);
    const encoded = `=?UTF-8?B?${Buffer.from(`Re: ${subject}`).toString('base64')}?=`;
    const raw = [
      `Authentication-Results: ${SERVER}; dmarc=pass`,
      `From: Maya <${maya.email}>`,
      `Subject: ${encoded}`,
      'Content-Type: text/plain; charset=utf-8',
      '',
      'That helped, thank you!',
      '',
      'On Tue, Mar 2, 2027 StreamerPay wrote:',
      '> Please update the driver.',
    ].join('\r\n');
    expect(await takeIn(raw)).toEqual({ stored: 0, support: 1, repeated: 0, unreadable: 0 });
    expect(await getSupportThread(shop.app, thread.threadId)).toMatchObject({
      ...{ status: 'escalated', waitingSince: shop.now },
    });
    const log = shop.logged.join('\n');
    expect(log).toContain(thread.threadId);
    expect(log).not.toMatch(/helped|driver|buyer\.test/);
    // Nothing sorts it, and nothing answers it by itself.
    expect(shop.queued.filter(({ name }) => name === 'reply-classify')).toEqual([]);
    expect(await shop.post()).toEqual([]);
  });

  it('refuses to send an answer with a foreign link', async () => {
    const maya = await buyer();
    await answer(await write(maya), 'Look at https://evil.example/now');
    expect(await shop.post()).toMatchObject([
      {
        ...{ status: 'refused', templateId: SUPPORT_TEMPLATE_ID },
        detail: expect.stringMatching(/a link that is not ours/) as string,
      },
    ]);
    expect(shop.outbox.sent).toEqual([]);
  });

  it('says nothing of an account that was deleted while the answer waited', async () => {
    const maya = await buyer();
    const thread = await write(maya);
    await answer(thread, 'Please update the driver.');
    await shop.sql`DELETE FROM support_threads WHERE id = ${thread.threadId}`;
    expect(await shop.post()).toEqual([{ status: 'missing' }]);
  });

  it('tells the founders about a buyer who has waited for five days, once', async () => {
    await shop.sql`
      UPDATE support_threads SET status = 'closed', waiting_since = NULL
      WHERE waiting_since IS NOT NULL
    `;
    const look = () =>
      remindOfSupport({
        ...{ sql: shop.app, alerter: shop.alerter, origin: 'https://streamerpay.example' },
        clock: () => shop.now,
      });
    expect(await look()).toBe(false);
    const thread = await write(await buyer());
    shop.later(4, 23);
    expect(await look()).toBe(false);
    expect(shop.alerts).toEqual([]);
    shop.later(0, 1);
    expect(await look()).toBe(true);
    expect(await look()).toBe(true);
    expect(shop.alerts).toHaveLength(1);
    expect(shop.alerts[0]).toMatchObject({
      key: SUPPORT_WAITING_ALERT,
      title: 'Somebody has waited 5 days for an answer from support',
      detail: { waiting: 1, answer: 'https://streamerpay.example/console/queue' },
    });
    await answer(thread, 'Please update the driver.');
    expect(await look()).toBe(false);
    expect(await shop.alerter.open([SUPPORT_WAITING_ALERT])).toEqual([]);
  });

  it('tells the founders once when the assistant has cost enough for a day', async () => {
    const look = () =>
      remindOfAssistant({
        ...{ sql: shop.app, alerter: shop.alerter, origin: 'https://streamerpay.example' },
        clock: () => shop.now,
      });
    const { buyerUserId: userId } = await buyer();
    const question = { userId, threadId: null, key: randomUUID(), text: 'How many devices?' };
    const { sealing } = shop.mail;
    const asked = await askAssistant(shop.app, sealing, question, shop.now);
    if (asked.status !== 'ask') throw new Error(asked.status);
    expect(await look()).toBe(false);
    await endAssistantQuestion(shop.app, sealing, asked.questionId, {
      ...{ reason: 'no_answer', requests: 4, now: shop.now },
      cost: BigInt(ASSISTANT.centsADay.everybody) * 1_000_000n,
    });
    expect(await look()).toBe(true);
    expect(await look()).toBe(true);
    const told = shop.alerts.filter(({ key }) => key === ASSISTANT_LIMIT_ALERT);
    expect(told).toHaveLength(1);
    shop.later(1, 1);
    expect(await look()).toBe(false);
    expect(await shop.alerter.open([ASSISTANT_LIMIT_ALERT])).toEqual([]);
  });
});
