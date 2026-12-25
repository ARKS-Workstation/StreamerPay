import { randomBytes, randomUUID } from 'node:crypto';

import { REPLIES_READ_FROM_STRANGERS, REPLIES_READ_PER_SENDER } from '@sp/config';
import {
  isCommercial,
  MESSAGE_KINDS,
  parseKeyring,
  sendPolicy,
  type MessageKind,
} from '@sp/domain';
import {
  NO_STOP,
  STOP_AND_MORE,
  STOP_ELSEWHERE_FIXTURES,
  STOP_ONLY,
  STOP_WORDY,
} from '@sp/domain/fixtures/stop-requests';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { closeAccount } from './closing';
import { seedStreamer } from './fixtures';
import type { TransactionalQueue } from './messages';
import { seedSale } from './money-fixtures';
import { REPLY_CLASSIFY_JOB, storeReply, type IncomingReply } from './replies';
import { openReplyWords } from './reply-record';
import { recipientState, saveEmailPreferences } from './suppressions';
import { seedCreator, useMigratedDatabase } from './test-helpers';

const keyring = () =>
  parseKeyring(`1:${randomBytes(32).toString('base64')}`, { min: 32, max: 32 }, 'SEALING_KEYS');
const NOW = new Date('2026-11-03T10:00:00Z');
const day = (n: number) => new Date(NOW.getTime() + n * 86_400_000);

describe('storing a reply (plan 4.1 inbound_replies, 11.3 step 1)', () => {
  const db = useMigratedDatabase();
  const sealing = keyring();
  let app: postgres.Sql;
  /** What the queue was asked for, each written in the reply's own transaction. */
  let jobs: { name: string; envelope: { requestId: string; payload: object } }[] = [];
  let refuse: Error | null = null;
  const queue: TransactionalQueue = {
    send: async (name, envelope, tx) => {
      if (refuse) throw refuse;
      await tx`SELECT 1`;
      jobs.push({ name, envelope });
      return randomUUID();
    },
  };

  beforeAll(() => {
    app = postgres(db.url, {
      max: 6,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  });
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });
  beforeEach(() => {
    jobs = [];
    refuse = null;
  });

  const lead = async (email: string, normalized = email): Promise<string> => {
    const [row] = await db.sql<{ id: string }[]>`
      INSERT INTO leads (email, email_normalized, import_batch_id, mx_ok)
      VALUES (${email}, ${normalized}, ${randomUUID()}, true) RETURNING id
    `;
    return row?.id ?? '';
  };
  const store = (sender: string, reply: Partial<IncomingReply> = {}) =>
    storeReply(
      app,
      { queue, sealing },
      {
        providerMessageId: `test:${randomUUID()}`,
        sender,
        senderCheck: 'pass',
        words: {
          subject: 'Re: Hi',
          text: 'Count me in',
          whole: false,
          attachments: 0,
          quotedFor: [],
        },
        automatic: null,
        receivedAt: NOW,
        ...reply,
      },
      { requestId: 'req-1', now: NOW },
    );
  /** The stored row of the reply this sent. */
  const stored = async (sent: ReturnType<typeof store>) => {
    const result = await sent;
    if (result.status !== 'stored') throw new Error(result.status);
    const [row] = await db.sql<
      {
        id: string;
        sender: string;
        sender_check: string;
        lead_id: string | null;
        creator_id: string | null;
        body_encrypted: Buffer;
        body_key_version: number;
        classification: Record<string, unknown> | null;
        model: string | null;
        human_label: string | null;
        received_at: Date;
        settled_at: Date | null;
      }[]
    >`SELECT * FROM inbound_replies WHERE id = ${result.id}`;
    if (!row) throw new Error('not stored');
    return { ...result, row };
  };

  it('stores a lead’s reply sealed, and queues its job without a word of it', async () => {
    const leadId = await lead('maya@streams.example');
    const words = {
      subject: 'Re: About the revenue',
      text: 'A private sentence 🎮',
      whole: false,
      attachments: 2,
      quotedFor: ['maya@streams.example'],
    };
    const { id, from, next, row } = await stored(
      store('maya@streams.example', { words, senderCheck: 'none' }),
    );
    expect({ from, next }).toEqual({ from: 'lead', next: 'classify' });
    expect(row).toMatchObject({
      sender: 'maya@streams.example',
      sender_check: 'none',
      lead_id: leadId,
      creator_id: null,
      classification: null,
      model: null,
      human_label: null,
      received_at: NOW,
      body_key_version: 1,
      settled_at: null,
    });
    expect(row.body_encrypted.includes('private')).toBe(false);
    expect(openReplyWords(sealing, row)).toEqual(words);
    // Bound to its own row, and to our key.
    expect(() => openReplyWords(sealing, { ...row, id: randomUUID() })).toThrow(/authentication/);
    expect(() => openReplyWords(keyring(), row)).toThrow(/authentication/);

    expect(jobs).toEqual([
      { name: REPLY_CLASSIFY_JOB, envelope: { requestId: 'req-1', payload: { replyId: id } } },
    ]);
  });

  it('stores an empty reply: a person who sent only a picture still wrote to us', async () => {
    const words = { subject: '', text: '', whole: false, attachments: 1, quotedFor: [] };
    const { row } = await stored(store('empty@streams.example', { words }));
    expect(openReplyWords(sealing, row)).toEqual(words);
  });

  it('finds the sender by the normalized address', async () => {
    const leadId = await lead('sam.plays@gmail.com', 'samplays@gmail.com');
    const { row } = await stored(store('samplays+games@googlemail.com'));
    expect(row).toMatchObject({ lead_id: leadId, sender: 'samplays+games@googlemail.com' });
  });

  it('knows a creator by the mailbox that they sign in with, and by no other', async () => {
    const { creatorId } = await seedCreator(db.sql, 'reply_creator');
    await lead('reply_creator@example.com');
    const own = await stored(store('Reply_Creator@example.com'));
    expect(own).toMatchObject({ from: 'creator', row: { creator_id: creatorId, lead_id: null } });

    // They came from the invitation of a lead with another address, who may have forwarded it. What the
    // lead writes is the lead's: nobody answers it with what the creator earns.
    const leadId = await lead('old-address@streams.example');
    await db.sql`
      UPDATE leads SET status = 'signed_up', creator_id = ${creatorId} WHERE id = ${leadId}
    `;
    const old = await stored(store('old-address@streams.example'));
    expect(old).toMatchObject({ from: 'lead', row: { creator_id: null, lead_id: leadId } });

    // At this host, a tag can be another person's mailbox.
    const { userId } = await seedCreator(db.sql, 'reply_tag');
    expect((await stored(store('reply_tag+x@example.com'))).from).toBe('unknown');
    await db.sql`
      UPDATE users SET email = 'reply.tag@gmail.com', email_normalized = 'replytag@gmail.com'
      WHERE id = ${userId}
    `;
    expect((await stored(store('replytag+x@googlemail.com'))).from).toBe('creator');
  });

  it('ties a reply to a closed account only while we keep its address', async () => {
    // Whoever closed the streamer's side alone is a buyer like any other: support hears them.
    const closed = await seedCreator(db.sql, 'reply_closed');
    await db.sql`UPDATE creators SET status = 'closed' WHERE id = ${closed.creatorId}`;
    expect((await store('reply_closed@example.com')).status).toBe('support');
    expect(jobs).toEqual([]);

    // Money is on its way to somebody who closed their account, and we have asked them to reply.
    const kim = await seedStreamer(db.sql, 'reply_kim');
    const address = 'reply_kim@streamer.test';
    await seedSale(db.sql, { code: kim.code, at: day(-40) });
    await closeAccount(app, { userId: kim.userId, scope: 'account', now: day(-1) });
    for (const automatic of [null, 'list'] as const) {
      expect(await stored(store(address, { automatic }))).toMatchObject({
        ...{ from: 'creator', next: 'classify' },
        row: { creator_id: kim.creatorId, lead_id: null },
      });
    }
    expect(await stored(store(address, { automatic: 'auto_reply' }))).toMatchObject({
      next: 'automatic',
    });

    // Once nothing is, the address goes, and with it what we knew.
    const gone = await seedStreamer(db.sql, 'reply_gone');
    await closeAccount(app, { userId: gone.userId, scope: 'account', now: day(-1) });
    expect(await stored(store('reply_gone@streamer.test'))).toMatchObject({
      ...{ from: 'unknown', row: { creator_id: null, lead_id: null } },
    });
  });

  it('stores a stranger’s reply as nobody’s, and reads it too', async () => {
    const { from, next, row } = await stored(store('press@paper.example'));
    expect({ from, next }).toEqual({ from: 'unknown', next: 'classify' });
    expect(row).toMatchObject({ lead_id: null, creator_id: null });
    expect(jobs).toHaveLength(1);
    // An address that normalizes to nothing is a stranger's too.
    expect((await stored(store('....@gmail.com'))).from).toBe('unknown');
  });

  it('stores one message once, however often and however many at a time it comes', async () => {
    const again = { providerMessageId: 'test:same' };
    const results = await Promise.all(
      Array.from({ length: 6 }, () => store('twice@streams.example', again)),
    );
    expect(results.map((result) => result.status).sort()).toEqual([
      ...Array.from({ length: 5 }, () => 'repeated'),
      'stored',
    ]);
    expect(jobs).toHaveLength(1);
    const rows = await db.sql`
      SELECT 1 FROM inbound_replies WHERE provider_message_id = 'test:same'
    `;
    expect(rows).toHaveLength(1);
  });

  it('stores nothing when its job cannot be queued', async () => {
    refuse = new Error('the queue is down');
    const reply = { providerMessageId: 'test:no-queue' };
    await expect(store('later@streams.example', reply)).rejects.toThrow('the queue is down');
    refuse = null;
    expect((await store('later@streams.example', reply)).status).toBe('stored');
  });

  it('files what a program sent as an automatic reply, with nothing to classify', async () => {
    const leadId = await lead('away@streams.example');
    const { next, row } = await stored(store('away@streams.example', { automatic: 'auto_reply' }));
    expect(next).toBe('automatic');
    expect(row).toMatchObject({
      lead_id: leadId,
      model: 'headers',
      classification: { category: 'auto_reply', needs_human: false, confidence: 'high' },
      settled_at: NOW,
    });
    expect(jobs).toEqual([]);
    // It is no sign of interest: the lead stays where it was.
    const [after] = await db.sql`SELECT status FROM leads WHERE id = ${leadId}`;
    expect(after).toEqual({ status: 'imported' });
  });

  it('reads a lead whose mail tool looks like a mailing list, and no list of a stranger', async () => {
    await lead('newsletter@streams.example');
    expect(await store('newsletter@streams.example', { automatic: 'list' })).toMatchObject({
      from: 'lead',
      next: 'classify',
    });
    expect(await store('digest@lists.example', { automatic: 'list' })).toMatchObject({
      from: 'unknown',
      next: 'automatic',
    });
  });

  it('keeps no token of ours that came back in a quote', async () => {
    const token = `1.${'aB3_-'.repeat(12)}`;
    const text =
      `https://streamerpay.example/join?t=${token} and https://eu.safelinks.example/?url=https%3A%2F%2Fstreamerpay.example%2Funsubscribe%3Ft%3D${token}&data=1 ` +
      'and https://youtu.be/dQw4w9WgXcQ?t=42';
    const words = { subject: '', text, whole: true, attachments: 0, quotedFor: [] };
    const { row } = await stored(store('quote@streams.example', { words }));
    expect(openReplyWords(sealing, row).text).toBe(
      'https://streamerpay.example/join?t=… and https://eu.safelinks.example/?url=https%3A%2F%2Fstreamerpay.example%2Funsubscribe%3Ft%3D…&data=1 ' +
        'and https://youtu.be/dQw4w9WgXcQ?t=42',
    );
  });

  describe('the keyword pre-filter (plan 11.3 step 2, AT-43)', () => {
    const wrote = (text: string, quotedFor: string[] = []) => ({
      words: { subject: 'Re: Hi', text, whole: false, attachments: 0, quotedFor },
    });
    /** Why nothing commercial goes to an address, by what the database holds; null when it may. */
    const held = async (address: string) => {
      const [row] = await db.sql<{ reason: string; source: string }[]>`
        SELECT reason, source FROM suppressions WHERE email_normalized = ${address}
      `;
      return row ?? null;
    };
    const statusOf = async (id: string) => {
      const [row] = await db.sql<{ status: string }[]>`SELECT status FROM leads WHERE id = ${id}`;
      return row?.status;
    };

    it('stops 100% of the unsubscribe set with no model at all, and nobody else', async () => {
      const asks = [
        ...STOP_ONLY,
        ...STOP_AND_MORE,
        ...STOP_WORDY,
        ...Object.values(STOP_ELSEWHERE_FIXTURES).flat(),
      ];
      const send = async (texts: readonly string[], name: string) => {
        const addresses = texts.map((_, i) => `${name}-${i}@set.example`);
        await db.sql`
          INSERT INTO leads ${db.sql(
            addresses.map((address) => ({
              email: address,
              email_normalized: address,
              import_batch_id: randomUUID(),
              mx_ok: true,
              status: 'in_sequence',
            })),
          )}
        `;
        const results = await Promise.all(
          texts.map((text, i) => store(addresses[i] ?? '', wrote(text))),
        );
        const rows = await db.sql<{ email_normalized: string; stopped: boolean }[]>`
          SELECT l.email_normalized, lead_sequence_stop(l.id) IS NOT NULL AS stopped
          FROM leads l LEFT JOIN suppressions s USING (email_normalized)
          WHERE l.email_normalized IN ${db.sql(addresses)}
            AND (s.reason IS NOT DISTINCT FROM 'unsubscribe') = (l.status = 'unsubscribed')
        `;
        const stopped = new Map(rows.map((row) => [row.email_normalized, row.stopped]));
        return texts.map((text, i) => {
          const result = results[i];
          return {
            text,
            stopped: stopped.get(addresses[i] ?? ''),
            told: result?.status === 'stored' && result.stopped,
          };
        });
      };
      expect(asks.length).toBeGreaterThan(200);
      for (const { text, stopped, told } of await send(asks, 'asks')) {
        expect({ text, stopped, told }).toEqual({ text, stopped: true, told: true });
      }
      for (const { text, stopped, told } of await send(NO_STOP, 'stays')) {
        expect({ text, stopped, told }).toEqual({ text, stopped: false, told: false });
      }
      // Some 250 replies, each stored in a transaction of its own.
    }, 20_000);

    it('files a bare request as read, and leaves the rest of a longer one to be read', async () => {
      const leadId = await lead('bare@streams.example');
      const bare = await stored(store('bare@streams.example', wrote('STOP')));
      expect(bare).toMatchObject({ next: 'classify', stopped: true });
      expect(bare.row).toMatchObject({
        model: 'keywords',
        classification: { category: 'unsubscribe', needs_human: false, confidence: 'high' },
        // The job still has to record that a person wrote.
        settled_at: null,
      });
      expect(await held('bare@streams.example')).toEqual({
        reason: 'unsubscribe',
        source: 'reply_filter',
      });
      expect(await statusOf(leadId)).toBe('unsubscribed');

      const longer = await stored(
        store('longer@streams.example', wrote('Unsubscribe me. Where did you get my address?')),
      );
      expect(longer).toMatchObject({ next: 'classify', stopped: true });
      expect(longer.row).toMatchObject({ model: null, classification: null });
      expect(await held('longer@streams.example')).not.toBeNull();
      // Both go on to the job: what it does with them is the classifier's part.
      expect(jobs).toHaveLength(2);
    });

    it('lets nothing commercial go to them, and what an account needs still go', async () => {
      const { creatorId } = await seedCreator(db.sql, 'reply_stops');
      const sent = await store('reply_stops@example.com', wrote('please stop emailing me'));
      expect(sent).toMatchObject({ from: 'creator', stopped: true });
      const state = await recipientState(app, 'reply_stops@example.com');
      const kinds = Object.keys(MESSAGE_KINDS) as MessageKind[];
      // An answer to what they wrote before they stopped us is one more email they did not want.
      expect(kinds.filter((kind) => sendPolicy(kind, state).send)).toEqual(
        kinds.filter((kind) => !isCommercial(kind) && kind !== 'answer'),
      );
      const [row] = await db.sql`SELECT status FROM creators WHERE id = ${creatorId}`;
      expect(row).toEqual({ status: 'active' });
    });

    it('stops every address we have for them, whichever they write from', async () => {
      // A creator who was a lead with another address, writing from the account's.
      const { creatorId } = await seedCreator(db.sql, 'reply_two');
      const old = await lead('two-old@streams.example');
      await db.sql`
        UPDATE leads SET status = 'signed_up', creator_id = ${creatorId} WHERE id = ${old}
      `;
      await store('reply_two@example.com', wrote('unsubscribe'));
      expect(await held('reply_two@example.com')).not.toBeNull();
      expect(await held('two-old@streams.example')).not.toBeNull();
      // Their account and what they became stay as they are.
      expect(await statusOf(old)).toBe('signed_up');

      // A stranger's address, with our email to a lead quoted below.
      const other = await lead('quoted@streams.example');
      const sent = await store(
        'manager@agency.example',
        wrote('Please take this address off your list', [
          'quoted@streams.example',
          'not an address',
        ]),
      );
      expect(sent).toMatchObject({ from: 'unknown', stopped: true });
      expect(await held('manager@agency.example')).not.toBeNull();
      expect(await held('quoted@streams.example')).not.toBeNull();
      expect(await statusOf(other)).toBe('unsubscribed');

      // Without a request, the quoted address is only one we wrote to.
      await lead('asked@streams.example');
      await store('friend@agency.example', wrote('Is this real?', ['asked@streams.example']));
      expect(await held('asked@streams.example')).toBeNull();
    });

    it('counts from a sender we cannot verify, from a program, and past the day’s limit', async () => {
      const forged = await store('forged@streams.example', {
        ...wrote('stop'),
        senderCheck: 'fail',
      });
      expect(forged).toMatchObject({ stopped: true });
      expect(await held('forged@streams.example')).not.toBeNull();

      const left = await stored(
        store('left@streams.example', {
          ...wrote('Maya has left. Please remove this address from your mailing list.'),
          automatic: 'auto_reply',
        }),
      );
      expect(left).toMatchObject({ next: 'automatic', stopped: true });
      expect(left.row).toMatchObject({
        model: 'keywords',
        classification: { category: 'unsubscribe' },
        settled_at: NOW,
      });
      expect(await held('left@streams.example')).not.toBeNull();
      // A program's mail with the word in its footer is only that.
      const away = await store('away-too@streams.example', {
        ...wrote('I am away until Monday.\n\nUnsubscribe | Preferences'),
        automatic: 'auto_reply',
      });
      expect(away).toMatchObject({ next: 'automatic', stopped: false });

      const sender = 'often@streams.example';
      await lead(sender);
      for (let i = 0; i < REPLIES_READ_PER_SENDER; i += 1) await store(sender);
      expect(await held(sender)).toBeNull();
      expect(await store(sender, wrote('Stop emailing me. Who gave you this?'))).toMatchObject({
        next: 'over_limit',
        stopped: true,
      });
      expect(await held(sender)).not.toBeNull();
      // A bare one needs no reading, so it is no part of the limit.
      expect(await store(sender, wrote('Stop emailing me'))).toMatchObject({
        next: 'classify',
        stopped: true,
      });
    });

    it('stands even when the reply itself cannot be stored', async () => {
      refuse = new Error('the queue is down');
      const reply = { providerMessageId: 'test:stop-first', ...wrote('unsubscribe') };
      await expect(store('first@streams.example', reply)).rejects.toThrow('the queue is down');
      expect(await held('first@streams.example')).not.toBeNull();
    });

    it('keeps a complaint a complaint, and takes a message that comes again for one', async () => {
      await db.sql`
        INSERT INTO suppressions (email_normalized, reason, source)
        VALUES ('angry@streams.example', 'complaint', 'resend:evt')
      `;
      await store('angry@streams.example', wrote('stop'));
      expect(await held('angry@streams.example')).toMatchObject({ reason: 'complaint' });

      // They wrote "stop", then turned recaps back on themselves; the same message says no more.
      const reply = { providerMessageId: 'test:stop-again', ...wrote('stop') };
      await store('back@streams.example', reply);
      const switches = { lead_mail: false, nudges: false, recaps: true };
      await saveEmailPreferences(app, 'back@streams.example', switches, NOW);
      expect(await store('back@streams.example', reply)).toEqual({ status: 'repeated' });
      const state = await recipientState(app, 'back@streams.example');
      expect(sendPolicy('recap', state)).toMatchObject({ send: true });
      expect(sendPolicy('nudge', state)).toMatchObject({ send: false });
    });

    it('takes the same request many times at once', async () => {
      await lead('rush@streams.example');
      const results = await Promise.all(
        Array.from({ length: 6 }, () =>
          store(
            'rush@streams.example',
            wrote('STOP', ['rush@streams.example', 'rush-too@streams.example']),
          ),
        ),
      );
      expect(results.every((result) => result.status === 'stored' && result.stopped)).toBe(true);
      expect(await held('rush-too@streams.example')).not.toBeNull();
    });
  });

  it('reads so many a day from one address, then says so once', async () => {
    const sender = 'loop@streams.example';
    await lead(sender);
    // Automatic ones do not count towards it.
    await store(sender, { automatic: 'bounce' });
    const at = (i: number) => ({ receivedAt: new Date(NOW.getTime() + i * 1000) });
    for (let i = 0; i < REPLIES_READ_PER_SENDER; i += 1) {
      expect(await store(sender, at(i))).toMatchObject({ next: 'classify' });
    }
    // The first past it waits for a founder; the later ones for nobody.
    const unread = { category: 'other', needs_human: true, confidence: 'low' };
    const over = await stored(store(sender, at(100)));
    expect(over).toMatchObject({
      next: 'over_limit',
      row: { model: 'sender_limit', classification: unread, settled_at: null },
    });
    expect(await stored(store(sender, at(101)))).toMatchObject({
      next: 'over_limit',
      row: { model: 'sender_limit', classification: unread, settled_at: NOW },
    });
    expect(jobs).toHaveLength(REPLIES_READ_PER_SENDER);
    // A machine that goes on writing stays unread, also past the first day.
    for (let i = 0; i <= REPLIES_READ_PER_SENDER; i += 1) {
      expect(await store(sender, at(20 * 3600 + i))).toMatchObject({ next: 'over_limit' });
    }
    expect(await store(sender, at(24 * 3600 + 200))).toMatchObject({ next: 'over_limit' });
    const items = await db.sql<{ subject: string; evidence: { why: string } }[]>`
      SELECT subject, evidence FROM founder_queue_items
      WHERE kind = 'reply'
        AND subject IN (SELECT 'inbound_reply:' || id FROM inbound_replies WHERE sender = ${sender})
    `;
    expect(items).toEqual([
      {
        subject: `inbound_reply:${over.id}`,
        evidence: {
          why: `They wrote over ${REPLIES_READ_PER_SENDER} times in a day; later ones wait unread`,
          category: null,
          topics: [],
        },
      },
    ]);
    // Once it has been quiet for a day it is read again, and another address was never held up.
    expect(await store(sender, at(44 * 3600 + 300))).toMatchObject({ next: 'classify' });
    expect(await store('calm@streams.example')).toMatchObject({ next: 'classify' });
  });

  it('reads so many a day from one person, however they spell their address', async () => {
    const { creatorId, userId } = await seedCreator(db.sql, 'many_ways');
    await db.sql`
      UPDATE users SET email = 'many.ways@gmail.com', email_normalized = 'manyways@gmail.com'
      WHERE id = ${userId}
    `;
    const leadId = await lead('kim.plays@streams.example');
    const day = Date.parse('2026-12-02T10:00:00Z');
    const at = (i: number) => ({ receivedAt: new Date(day + i * 1000) });
    for (const [spelling, theirs] of [
      [(i: number) => `kim.plays+${i}@streams.example`, { lead_id: leadId }],
      [(i: number) => `m.anyways+${i}@googlemail.com`, { creator_id: creatorId }],
    ] as const) {
      // Anybody can write in their name, and then only that is left unread.
      const forged = { senderCheck: 'fail' } as const;
      for (let i = 0; i < REPLIES_READ_PER_SENDER; i += 1) {
        const sent = await stored(store(spelling(i), { ...at(i), ...forged }));
        expect(sent).toMatchObject({ next: 'classify', row: theirs });
      }
      for (const [i, first] of [
        [100, true],
        [101, false],
      ] as const) {
        expect(await stored(store(spelling(i), { ...at(i), ...forged }))).toMatchObject({
          next: 'over_limit',
          row: { model: 'sender_limit', settled_at: first ? null : NOW },
        });
      }
      expect(await store(spelling(0), at(200))).toMatchObject({ next: 'classify' });
    }
  });

  it('reads so many a day from people we do not know, all together, then says so once', async () => {
    const day = Date.parse('2026-11-20T10:00:00Z');
    const at = (i: number) => ({ receivedAt: new Date(day + i * 1000) });
    // Programs do not count towards it.
    await store('list@ads.example', { automatic: 'list', ...at(0) });
    for (let i = 0; i < REPLIES_READ_FROM_STRANGERS; i += 1) {
      expect(await store(`advertiser-${i}@ads.example`, at(i))).toMatchObject({ next: 'classify' });
    }
    const over = await stored(store('one-more@ads.example', at(100)));
    expect(over).toMatchObject({
      next: 'over_limit',
      row: { model: 'strangers_limit', settled_at: null },
    });
    const stop = {
      subject: 'Re: Hi',
      text: 'Unsubscribe me, and tell me who sold you my address',
      whole: false,
      attachments: 0,
      quotedFor: [],
    };
    expect(await stored(store('last@ads.example', { ...at(101), words: stop }))).toMatchObject({
      next: 'over_limit',
      stopped: true,
      row: { model: 'strangers_limit', settled_at: NOW },
    });
    for (let i = 0; i <= REPLIES_READ_FROM_STRANGERS; i += 1) {
      expect(await store(`flood-${i}@ads.example`, at(20 * 3600 + i))).toMatchObject({
        next: 'over_limit',
      });
    }
    const items = await db.sql<{ subject: string; evidence: { why: string } }[]>`
      SELECT subject, evidence FROM founder_queue_items
      WHERE kind = 'reply' AND subject IN (
        SELECT 'inbound_reply:' || id FROM inbound_replies WHERE model = 'strangers_limit'
      )
    `;
    expect(items).toEqual([
      {
        subject: `inbound_reply:${over.id}`,
        evidence: {
          why: `People we do not know wrote over ${REPLIES_READ_FROM_STRANGERS} times in a day; later ones wait unread`,
          category: null,
          topics: [],
        },
      },
    ]);
    // People we know are read all the same, and so are strangers a day after the ones that were
    // read, however many have written since.
    await lead('known@streams.example');
    expect(await store('known@streams.example', at(102))).toMatchObject({ next: 'classify' });
    expect(await store('one-more@ads.example', at(24 * 3600 + 200))).toMatchObject({
      next: 'classify',
    });
  });

  it('lets the application fill in what was found, and change nothing else', async () => {
    const { id } = await stored(store('fixed@streams.example'));
    const answer = { category: 'other', needs_human: true, confidence: 'low', summary: 'Hm' };
    await app`
      UPDATE inbound_replies SET classification = ${app.json(answer)}, model = 'test',
        human_label = 'question', settled_at = now() WHERE id = ${id}
    `;
    for (const change of [
      app`UPDATE inbound_replies SET sender = 'x@y.example' WHERE id = ${id}`,
      app`UPDATE inbound_replies SET lead_id = NULL WHERE id = ${id}`,
      app`UPDATE inbound_replies SET sender_check = 'pass' WHERE id = ${id}`,
      app`UPDATE inbound_replies SET body_encrypted = ${Buffer.alloc(40)} WHERE id = ${id}`,
      app`DELETE FROM inbound_replies WHERE id = ${id}`,
    ]) {
      await expect(change).rejects.toThrow(/permission denied/);
    }
    await expect(
      db.sql`UPDATE inbound_replies SET sender_check = 'maybe' WHERE id = ${id}`,
    ).rejects.toThrow(/inbound_replies_sender_check_check/);
  });
});
