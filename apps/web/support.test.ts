import { randomUUID } from 'node:crypto';

import {
  askAssistant,
  createSessionStore,
  endAssistantQuestion,
  getQueueItem,
  getSupportThread,
  issueConsoleInvite,
  migrate,
  openQueueItems,
  sendSupportRequest,
  supportMessages,
  type RateLimiter,
  type SessionStore,
  type TransactionalQueue,
} from '@sp/db';
import { seedOrder } from '@sp/db/fixtures';
import {
  generateKeyEntry,
  parseKeyring,
  SESSION_COOKIE_NAME,
  SUPPORT_MESSAGE_MAX,
  SUPPORT_TOPICS,
} from '@sp/domain';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { webLogger } from './lib/log';
import { contactPath } from './lib/paths';
import { openedItemView, queueFormat, queueRoutes, type QueueItemView } from './lib/queue';
import { contactView, supportRoute, topicOf } from './lib/support';

const ORIGIN = 'https://streamerpay.example';
const NOW = new Date('2027-03-02T10:00:00Z');
const dates = { locale: 'en-US', timeZone: 'Europe/Stockholm', now: NOW };

describe('support on the site and in the console (M2.28)', () => {
  const db = useTestDatabase();
  const sealing = parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS');
  let app: postgres.Sql;
  let sessions: SessionStore;
  const logged: string[] = [];
  let allowed = true;
  let asked: unknown[] = [];
  const limiter: RateLimiter = {
    check: async (...check) => {
      asked.push(check.slice(0, 2));
      return allowed ? { allowed: true } : { allowed: false, retryAfterSeconds: 40_000 };
    },
  };

  beforeAll(async () => {
    vi.stubEnv('APP_ENV', 'test');
    vi.stubEnv('PUBLIC_ORIGIN', ORIGIN);
    await migrate(db.url);
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    sessions = createSessionStore(app);
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    vi.unstubAllEnvs();
    await app.end({ timeout: 5 });
  });
  beforeEach(() => {
    logged.length = 0;
    asked = [];
    allowed = true;
  });

  let people = 0;
  /** Somebody signed in, who bought the horror game yesterday. */
  const buyer = async () => {
    people += 1;
    const email = `maya-${people}@buyer.test`;
    const at = new Date('2027-03-01T22:30:00Z');
    const { buyerUserId: userId, orderId } = await seedOrder(db.sql, {
      ...{ buyer: { email }, at, taxCents: 270n },
    });
    const { token } = await sessions.signIn({ userId, method: 'email_code', presentedToken: null });
    return { email, userId, orderId, cookie: `${SESSION_COOKIE_NAME}=${token}` };
  };
  type Buyer = Awaited<ReturnType<typeof buyer>>;
  const route = supportRoute(() => ({
    ...{ sql: app, sessions, limiter, sealing, clientIp: () => '203.0.113.7', clock: () => NOW },
    logger: webLogger('info', { write: (line: string) => logged.push(line) }),
  }));
  const fields = (who: Buyer, change: Record<string, unknown> = {}) => ({
    ...{ key: randomUUID(), topic: 'not_working', about: who.orderId, details: true },
    ...{ text: 'It stops at the menu.', ...change },
  });
  const post = (cookie: string | null, body: unknown) =>
    route(
      new Request(`${ORIGIN}/help/contact/send`, {
        method: 'POST',
        headers: {
          ...{ accept: 'application/json', 'content-type': 'application/json' },
          ...(cookie ? { cookie } : {}),
        },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      }),
    );
  /** As the browser sends it by itself, before the page's script runs. */
  const submit = (cookie: string | null, body: Record<string, string>) =>
    route(
      new Request(`${ORIGIN}/help/contact/send`, {
        method: 'POST',
        headers: cookie ? { cookie } : {},
        body: new URLSearchParams(body),
      }),
    );
  const refusal = async (answer: Response) => {
    expect(answer.headers.get('cache-control')).toBe('no-store');
    const { error } = (await answer.json()) as { error: { code: string } };
    return [answer.status, error.code];
  };
  const threads = (userId: string) => db.sql<{ id: string; reference: string; topic: string }[]>`
    SELECT id, reference, topic FROM support_threads WHERE buyer_user_id = ${userId}
    ORDER BY created_at, id
  `;

  describe('the form', () => {
    it('sends what somebody writes to the founders, and logs none of it', async () => {
      const maya = await buyer();
      const answer = await post(maya.cookie, fields(maya, { text: '  It stops.\r\n\r\nAlways. ' }));
      expect(answer.status).toBe(200);
      const [thread] = await threads(maya.userId);
      expect(await answer.json()).toEqual({ reference: thread?.reference });
      const { messages } = await supportMessages(app, sealing, thread?.id ?? '', 5);
      expect(messages).toMatchObject([
        { author: 'buyer', withDetails: true, words: { text: 'It stops.\n\nAlways.' } },
      ]);
      expect(asked).toEqual([['support.send', { ip: '203.0.113.7', account: maya.userId }]]);
      const log = logged.join('\n');
      expect(log).toContain(thread?.id);
      expect(log).not.toMatch(/stops|Always|buyer\.test|203\.0/);
    });

    it('takes one press once, and the next message too', async () => {
      const maya = await buyer();
      const one = fields(maya);
      const [first, second] = [await post(maya.cookie, one), await post(maya.cookie, one)];
      expect(await second.json()).toEqual(await first.json());
      await post(maya.cookie, { ...one, key: randomUUID() });
      expect(await threads(maya.userId)).toHaveLength(2);
    });

    it('refuses what it cannot send, and says why', async () => {
      const [maya, bo] = [await buyer(), await buyer()];
      const sent = async (body: unknown, cookie: string | null = maya.cookie) =>
        refusal(await post(cookie, body));
      expect(await sent(fields(maya), null)).toEqual([401, 'signed_out']);
      expect(await sent(fields(maya), `${SESSION_COOKIE_NAME}=nobody`)).toEqual([
        ...[401, 'signed_out'],
      ]);
      expect(await sent(fields(maya, { text: ' \n\u200b\t ' }))).toEqual([422, 'no_text']);
      expect(await sent(fields(maya, { text: 'x'.repeat(SUPPORT_MESSAGE_MAX + 1) }))).toEqual([
        ...[422, 'too_long'],
      ]);
      expect(await sent(fields(maya, { about: bo.orderId }))).toEqual([409, 'unknown_game']);
      for (const wrong of [
        '{',
        fields(maya, { topic: 'broken' }),
        fields(maya, { key: '1' }),
        fields(maya, { about: 'mine' }),
        fields(maya, { more: true }),
        fields(maya, { text: 'x'.repeat(SUPPORT_MESSAGE_MAX + 1_001) }),
      ]) {
        expect((await sent(wrong))[0]).toBe(400);
      }
      expect((await sent(fields(maya, { text: 'x'.repeat(40_000) })))[0]).toBe(413);
      allowed = false;
      const limited = await post(maya.cookie, fields(maya));
      expect(limited.headers.get('retry-after')).toBe('40000');
      expect(await refusal(limited)).toEqual([429, 'rate_limited']);
      expect(await threads(maya.userId)).toEqual([]);
      expect(logged.join('\n')).not.toContain('It stops');
    });

    it('works when the browser sends it by itself', async () => {
      const maya = await buyer();
      const form = { ...{ key: randomUUID(), topic: 'refunds', about: '' }, text: 'Hello' };
      // About no game there is nothing to go along, whatever the box says.
      const answer = await submit(maya.cookie, { ...form, details: 'on' });
      const [thread] = await threads(maya.userId);
      const [first] = (await supportMessages(app, sealing, thread?.id ?? '', 5)).messages;
      expect(first?.withDetails).toBe(false);
      expect(answer.status).toBe(303);
      expect(answer.headers.get('location')).toBe(`/help/contact?sent=${thread?.reference}`);
      // The box is there only while it is ticked.
      const about = { ...form, key: randomUUID(), about: maya.orderId, details: 'on' };
      await submit(maya.cookie, about);
      const [, second] = await threads(maya.userId);
      const { messages } = await supportMessages(app, sealing, second?.id ?? '', 5);
      expect(messages[0]?.withDetails).toBe(true);
      const again = async (body: Record<string, string>, cookie: string | null = maya.cookie) =>
        (await submit(cookie, body)).headers.get('location');
      expect(await again({ ...form, text: ' ' })).toBe('/help/contact/refunds?again=1');
      expect(await again(form, null)).toBe('/help/contact/refunds?again=1');
      expect(await again({ key: 'x' })).toBe('/help/contact?again=1');
    });

    it('opens with the conversation that the assistant handed over, and takes it along', async () => {
      const [maya, bo] = [await buyer(), await buyer()];
      const ask = async (text: string, threadId: string | null = null) => {
        const question = { userId: maya.userId, threadId, key: randomUUID(), text };
        const taken = await askAssistant(app, sealing, question, NOW);
        if (taken.status !== 'ask') throw new Error(taken.status);
        return { id: taken.questionId, chat: taken.talk.threadId };
      };
      const end = { requests: 1, cost: 0n, now: NOW };
      const { id, chat } = await ask('How many devices?');
      const answer = { answer: 'Up to 3.', sections: [], flow: null };
      await endAssistantQuestion(app, sealing, id, { ...answer, ...end });
      const next = await ask('And on a Mac?', chat);
      const about = { topic: 'activation', orderId: maya.orderId } as const;
      await endAssistantQuestion(app, sealing, next.id, {
        reason: 'not_covered',
        ...about,
        ...end,
      });

      const from = { sql: app, sealing };
      const view = await contactView(from, maya.userId, { topic: null, chat }, dates);
      expect(view).toMatchObject({
        ...{ topic: 'activation', about: maya.orderId, chat: { id: chat, text: 'And on a Mac?' } },
      });
      expect((await contactView(from, bo.userId, { topic: null, chat }, dates)).chat).toBeNull();
      expect(
        (await contactView(from, bo.userId, { topic: null, chat: 'x' }, dates)).chat,
      ).toBeNull();

      const sent = fields(maya, { topic: 'activation', text: 'And on a Mac?', chat });
      expect((await post(maya.cookie, sent)).status).toBe(200);
      expect(await threads(maya.userId)).toMatchObject([{ id: chat, topic: 'activation' }]);
      expect(await getSupportThread(app, chat)).toMatchObject({ status: 'escalated' });
      const { messages } = await supportMessages(app, sealing, chat, 9);
      expect(messages.map(({ author }) => author)).toEqual([
        ...['buyer', 'assistant', 'buyer', 'buyer'],
      ]);
      // Somebody else's conversation is not theirs to go on.
      expect((await post(bo.cookie, fields(bo, { chat }))).status).toBe(200);
      expect(await threads(bo.userId)).toHaveLength(1);
    });

    it('shows their games, what goes along with each, and where the answer goes', async () => {
      const maya = await buyer();
      const view = await contactView(
        { sql: app, sealing },
        maya.userId,
        { topic: 'not_working' },
        dates,
      );
      expect(view).toMatchObject({
        ...{ topic: 'not_working', about: maya.orderId, answerTo: 'm•••@buyer.test' },
        ...{ answerDays: 7, sent: null, again: false },
        topics: [
          { value: 'not_working', label: 'The game doesn’t work' },
          { value: 'refunds', label: 'Refunds' },
          { value: 'activation', label: 'Activation and devices' },
          { value: 'other', label: 'Something else' },
        ],
        // The day is theirs: half past eleven in the evening in Stockholm.
        games: [
          {
            value: maya.orderId,
            label: 'Horror game, bought Mar 1 for $32.69',
            attached:
              'There’s nothing yet: the game was never activated, and has sent us no crash log.',
          },
        ],
      });
      const [copy] = await db.sql<{ id: string; game_id: string }[]>`
        SELECT id, game_id FROM entitlements WHERE order_id = ${maya.orderId}
      `;
      const installId = randomUUID();
      await db.sql`
        INSERT INTO devices (install_id, user_id, game_id, platform, entitlement_id, device_name)
        VALUES (${installId}, ${maya.userId}, ${copy?.game_id ?? ''}, 'windows', ${copy?.id ?? ''},
                'Attic PC')
      `;
      const attached = async () =>
        (await contactView({ sql: app, sealing }, maya.userId, { topic: null }, dates)).games[0]
          ?.attached;
      expect(await attached()).toBe(
        'The game has sent us no crash log yet, so that’s the name and system of 1 computer and when each was last online.',
      );
      for (const id of [randomUUID(), randomUUID()]) {
        await db.sql`
          INSERT INTO crash_reports (id, game_id, install_id, version, platform, signature_hash,
                                     log_object_key)
          VALUES (${id}, ${copy?.game_id ?? ''}, ${installId}, '1.0.0', 'windows',
                  ${'ab'.repeat(32)}, ${`horror/${id}.log`})
        `;
      }
      expect(await attached()).toMatch(/^That’s 2 crash logs, and the name and system of 1 comput/);

      // With more than one, none is picked for them, but the one that the page before it named.
      await seedOrder(db.sql, { buyer: { userId: maya.userId }, game: 'cozy', at: NOW });
      const pick = async (about?: string) =>
        (
          await contactView(
            { sql: app, sealing },
            maya.userId,
            { topic: null, ...(about ? { about } : {}) },
            dates,
          )
        ).about;
      expect(await pick()).toBeNull();
      expect(await pick(maya.orderId)).toBe(maya.orderId);
      expect(await pick((await buyer()).orderId)).toBeNull();
      // Only what can be a reference is shown as one.
      const shown = async (sent: string) =>
        (await contactView({ sql: app, sealing }, maya.userId, { topic: null, sent }, dates)).sent;
      expect(await shown('K7Q2MD')).toBe('K7Q2MD');
      expect(await shown('<b>hi')).toBeNull();
    });

    it('has an address for each topic', () => {
      expect(topicOf(undefined)).toBeNull();
      for (const topic of SUPPORT_TOPICS) {
        expect(topicOf(contactPath(topic).split('/').slice(3))).toBe(topic);
      }
      expect(contactPath('not_working')).toBe('/help/contact/not-working');
      for (const path of [['not_working'], ['refund'], ['refunds', 'x'], ['constructor'], ['']]) {
        expect(topicOf(path), path.join('/')).toBeUndefined();
      }
    });
  });

  describe('the console', () => {
    let ada = { userId: '', cookie: '' };
    const jobs: string[] = [];
    const queue: TransactionalQueue = {
      send: async (name) => {
        jobs.push(name);
        return randomUUID();
      },
    };
    const routes = () =>
      queueRoutes(() => ({
        ...{ sql: app, sessions, limiter, origin: ORIGIN, sealing, clock: () => NOW },
        env: { TRUSTED_PROXY_HEADER: undefined },
        queue: async () => queue,
      }));
    beforeAll(async () => {
      const { userId } = await issueConsoleInvite(db.sql, { email: 'ada@owner.test', now: NOW });
      const { token } = await sessions.signIn({ userId, method: 'passkey' });
      ada = { userId, cookie: `${SESSION_COOKIE_NAME}=${token}` };
    });
    const ask = async (path: 'letter' | 'decide', id: string, body: object) => {
      const request = new Request(`${ORIGIN}/console/api/queue/${id}/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: ada.cookie },
        body: JSON.stringify(body),
      });
      const response = await routes()[path](request, id);
      const json = (await response.json()) as {
        seen?: string;
        error?: { code: string; message: string };
      };
      return { status: response.status, ...json };
    };
    const open = async (who: Buyer) => {
      const sent = await sendSupportRequest(
        app,
        sealing,
        {
          ...{ userId: who.userId, topic: 'not_working', about: who.orderId, key: randomUUID() },
          ...{ text: '<img src=x onerror=alert(1)> It stops.', withDetails: false },
        },
        NOW,
      );
      if (sent.status !== 'sent') throw new Error(sent.status);
      const { items } = await openQueueItems(app, { limit: 1000 });
      const item = items.find(({ subject }) => subject === `support_thread:${sent.threadId}`);
      return { ...sent, itemId: item?.id ?? '' };
    };
    const view = async (itemId: string): Promise<QueueItemView> => {
      const item = await getQueueItem(app, itemId);
      if (!item) throw new Error('no item');
      return openedItemView(
        item,
        queueFormat(dates),
        { id: ada.userId, now: NOW },
        { sql: app, sealing, now: NOW },
      );
    };

    it('shows a conversation, and sends the founder’s answer to it', async () => {
      const maya = await buyer();
      const { itemId, threadId, reference } = await open(maya);
      const shown = await view(itemId);
      expect(shown).toMatchObject({
        ...{ kind: 'Support', title: 'The game doesn’t work, Horror game', read: '1' },
        letter: { decision: 'answer', to: maya.email, blocked: null },
      });
      expect(shown.sections[0]).toMatchObject({
        ...{ heading: 'What they wrote', text: '<img src=x onerror=alert(1)> It stops.' },
      });
      const letter = {
        ...{ subject: `The game doesn’t work (#${reference})`, signature: 'Ada' },
        text: 'Please update the driver.',
      };
      const looked = await ask('letter', itemId, { decision: 'answer', ...letter, read: '1' });
      expect(looked).toMatchObject({ status: 200, to: maya.email, ...letter });
      const done = await ask('decide', itemId, {
        ...{ decision: 'answer', read: '1' },
        letter: { ...letter, seen: looked.seen, sure: false },
      });
      expect(done).toMatchObject({ status: 200, decision: 'answer' });
      expect(jobs).toEqual(['message-send']);
      expect(await getSupportThread(app, threadId)).toMatchObject({ status: 'answered' });
      // Decided, there is nothing left to have read.
      expect((await view(itemId)).read).toBeNull();
    });

    it('takes no decision on less than there is to read', async () => {
      const maya = await buyer();
      const { itemId, reference } = await open(maya);
      const letter = {
        ...{ subject: `Hi (#${reference})`, text: 'Please update it.', signature: 'Ada' },
      };
      const { seen } = await ask('letter', itemId, { decision: 'answer', ...letter, read: '1' });
      await db.sql`
        INSERT INTO support_messages (id, thread_id, author, body_encrypted, body_key_version,
                                      created_at)
        SELECT ${randomUUID()}, thread_id, 'buyer', body_encrypted, body_key_version, now()
        FROM support_messages m JOIN support_threads t ON t.id = m.thread_id
        WHERE t.reference = ${reference}
      `;
      const refused = {
        status: 409,
        error: {
          code: 'more_to_read',
          message: 'There is something new since you opened this. Close this and read it first.',
        },
      };
      for (const read of ['1', null, undefined, '3']) {
        const more = read === undefined ? {} : { read };
        expect(
          await ask('letter', itemId, { decision: 'answer', ...letter, ...more }),
        ).toMatchObject(refused);
        expect(await ask('decide', itemId, { decision: 'close', ...more })).toMatchObject(refused);
        const sending = { ...letter, seen: seen ?? '', sure: true };
        expect(
          await ask('decide', itemId, { decision: 'answer', letter: sending, ...more }),
        ).toMatchObject(refused);
      }
      const { read } = await view(itemId);
      expect(read).toBe('2');
      expect(await ask('decide', itemId, { decision: 'close', read })).toMatchObject({
        status: 200,
      });
    });

    it('asks for the reference in the subject before anything is sent', async () => {
      const { itemId } = await open(await buyer());
      const letter = { subject: 'Your message', text: 'Please update it.', signature: 'Ada' };
      const { seen } = await ask('letter', itemId, { decision: 'answer', ...letter, read: '1' });
      expect(
        await ask('decide', itemId, {
          ...{ decision: 'answer', read: '1' },
          letter: { ...letter, seen: seen ?? '', sure: true },
        }),
      ).toMatchObject({
        status: 409,
        error: { code: 'refused', message: expect.stringMatching(/back into the subject/) },
      });
    });
  });
});
