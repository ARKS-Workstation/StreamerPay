import { randomBytes, randomUUID } from 'node:crypto';

import { parseKeyring, uuidv7, type ReplyClassification } from '@sp/domain';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { issueConsoleInvite } from './console';
import { decideQueueItem, getQueueItem } from './founder-queue';
import type { TransactionalQueue } from './messages';
import { QUEUE_KINDS } from './queue-kinds';
import {
  repliesDue,
  repliesForgotten,
  replyToFounders,
  storeReply,
  type IncomingReply,
} from './replies';
import {
  closeLead,
  getReply,
  lockReply,
  replyEvidence,
  saveClassification,
  settleReply,
  type ReplyWords,
} from './reply-record';
import { dueSequenceLeads, sequenceHold } from './sequence';
import { unsubscribeAddress } from './suppressions';
import { seedCreator, useMigratedDatabase } from './test-helpers';

const keyring = () =>
  parseKeyring(`1:${randomBytes(32).toString('base64')}`, { min: 32, max: 32 }, 'SEALING_KEYS');
const NOW = new Date('2026-11-03T10:00:00Z');
const HOUR = 3_600_000;
const SORTED: ReplyClassification = {
  summary: 'They want to join.',
  channel_urls: ['https://twitch.tv/maya'],
  question_topics: ['joining'],
  category: 'interested',
  confidence: 'medium',
  needs_human: false,
};

/**
 * A stored reply as the worker and the founder queue use it (plan 11.3, P23), as the app role:
 * whose it is, who has to do something about it next, what a founder reads of it, and what a
 * founder's decision writes down.
 */
describe('a stored reply', () => {
  const db = useMigratedDatabase();
  const sealing = keyring();
  const queue: TransactionalQueue = { send: () => Promise.resolve(randomUUID()) };
  let app: postgres.Sql;
  let founder = '';

  beforeAll(async () => {
    app = postgres(db.url, {
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    ({ userId: founder } = await issueConsoleInvite(db.sql, {
      email: 'ada@example.test',
      now: NOW,
    }));
  });
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });

  const lead = async (email: string): Promise<string> => {
    const [row] = await db.sql<{ id: string }[]>`
      INSERT INTO leads (email, email_normalized, import_batch_id, mx_ok, status)
      VALUES (${email}, ${email}, ${randomUUID()}, true, 'in_sequence') RETURNING id
    `;
    return row?.id ?? '';
  };
  const store = async (
    sender: string,
    words: Partial<ReplyWords> = {},
    reply: Partial<IncomingReply> = {},
  ): Promise<string> => {
    const result = await storeReply(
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
          ...words,
        },
        automatic: null,
        receivedAt: NOW,
        ...reply,
      },
      { requestId: 'req-1', now: NOW },
    );
    if (result.status !== 'stored') throw new Error(result.status);
    return result.id;
  };
  const read = async (id: string) => {
    const reply = await getReply(app, id);
    if (!reply) throw new Error('no reply');
    return reply;
  };
  /** Puts a reply before the founders, and decides its item. */
  const decide = async (id: string, decision: string, choice?: string) => {
    await replyToFounders(app, await read(id), 'It fits no category', NOW);
    const itemId = await itemOf(id);
    await decideQueueItem(app, itemId, {
      founderId: founder,
      decision,
      choice: choice ?? null,
      now: new Date(NOW.getTime() + HOUR),
    });
    return itemId;
  };
  const itemOf = async (id: string) => {
    const [item] = await db.sql<{ id: string }[]>`
      SELECT id FROM founder_queue_items WHERE subject = ${`inbound_reply:${id}`}
    `;
    return item?.id ?? '';
  };
  const due = async (id: string) => (await repliesDue(app, 1000)).includes(id);
  const engagements = (leadId: string) => db.sql<{ source: string; occurred_at: Date }[]>`
    SELECT source, occurred_at FROM funnel_events
    WHERE subject_id = ${leadId} AND event = 'lead.engaged'
  `;

  it('knows whose it is and where they stand with us, as of now', async () => {
    const leadId = await lead('maya@streams.example');
    const id = await store('maya@streams.example');
    const { creatorId } = await seedCreator(db.sql, 'record_creator');
    for (const [status, stage] of [
      ['imported', 'invited'],
      ['in_sequence', 'invited'],
      ['engaged', 'engaged'],
      ['unsubscribed', 'closed'],
      ['bounced', 'closed'],
      ['complained', 'closed'],
      ['not_a_streamer', 'closed'],
      ['signed_up', 'signed_up'],
    ]) {
      await db.sql`
        UPDATE leads SET status = ${status ?? ''},
          creator_id = ${status === 'signed_up' ? creatorId : null} WHERE id = ${leadId}
      `;
      expect(await read(id)).toMatchObject({ from: 'lead', leadId, stage });
    }
    expect(await read(await store('record_creator@example.com'))).toMatchObject({
      from: 'creator',
      leadId: null,
      stage: 'signed_up',
    });
    expect(await read(await store('nobody@paper.example'))).toMatchObject({
      from: 'unknown',
      leadId: null,
      stage: 'stranger',
    });
    for (const missing of [randomUUID(), 'visual', "' OR 1=1"]) {
      expect(await getReply(app, missing)).toBeNull();
    }
  });

  it('is sorted once, whichever answer comes first, and never over a founder', async () => {
    const id = await store('once@streams.example');
    const sorted = { model: 'claude-test', classification: SORTED };
    const other = {
      model: 'claude-test',
      classification: { ...SORTED, category: 'other' } as const,
    };
    const saved = await Promise.all([
      saveClassification(app, id, sorted),
      saveClassification(app, id, other),
    ]);
    expect(saved.filter(Boolean)).toHaveLength(1);
    const { classification } = await read(id);
    expect(await saveClassification(app, id, saved[0] ? other : sorted)).toBe(false);
    expect((await read(id)).classification).toEqual(classification);

    const labelled = await store('labelled@streams.example');
    await decide(labelled, 'sort', 'hostile');
    expect(await saveClassification(app, labelled, sorted)).toBe(false);
    expect(await read(labelled)).toMatchObject({ classification: null, label: 'hostile' });
  });

  it('waits for the worker, for a founder, for the worker again, then for no one', async () => {
    const id = await store('turns@streams.example');
    // Unsorted: its own job sorts it, not the one that acts on what is known.
    expect([await due(id), (await read(id)).done]).toEqual([false, false]);
    await saveClassification(app, id, { model: 'claude-test', classification: SORTED });
    expect([await due(id), (await read(id)).done]).toEqual([true, false]);
    await replyToFounders(app, await read(id), 'It fits no category', NOW);
    expect([await due(id), (await read(id)).done]).toEqual([false, true]);
    await decideQueueItem(app, await itemOf(id), {
      founderId: founder,
      decision: 'sort',
      choice: 'question',
      now: NOW,
    });
    expect([await due(id), (await read(id)).done]).toEqual([true, false]);
    expect(await read(id)).toMatchObject({ label: 'question', founderId: founder });
    await settleReply(app, id, NOW);
    expect([await due(id), (await read(id)).done]).toEqual([false, true]);
  });

  it('is read as whoever held it before left it', async () => {
    const id = await store('held@streams.example');
    let release: () => void = () => undefined;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked: () => void = () => undefined;
    const holds = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const first = app.begin(async (tx) => {
      const reply = await lockReply(tx, id);
      if (!reply) throw new Error('no reply');
      locked();
      await waiting;
      await replyToFounders(tx, reply, 'It fits no category', NOW);
    });
    await holds;
    const second = app.begin(async (tx) => (await lockReply(tx, id))?.done);
    // The second is waiting for the row by the time the first opens its item.
    await expect
      .poll(async () => {
        const [row] = await db.sql<{ n: number }[]>`
          SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
        `;
        return row?.n;
      })
      .toBe(1);
    release();
    await first;
    expect(await second).toBe(true);
    expect(await app.begin((tx) => lockReply(tx, randomUUID()))).toBeNull();
  });

  it('keeps the category a founder picks beside the one it had, and says so in the audit log', async () => {
    const id = await store('label@streams.example');
    await saveClassification(app, id, { model: 'claude-test', classification: SORTED });
    const itemId = await decide(id, 'sort', 'not_a_streamer');
    const [row] = await db.sql`
      SELECT human_label, model, classification->>'category' AS category, settled_at
      FROM inbound_replies WHERE id = ${id}
    `;
    expect(row).toEqual({
      human_label: 'not_a_streamer',
      model: 'claude-test',
      category: 'interested',
      settled_at: null,
    });
    const [audit] = await db.sql<{ actor: string; after: object }[]>`
      SELECT actor, after FROM audit_log WHERE entity = ${`founder_queue_item:${itemId}`}
    `;
    expect(audit).toMatchObject({
      actor: `founder:${founder}`,
      after: { decision: 'sort', choice: 'not_a_streamer' },
    });
    // Every category can be picked, and is one the table takes.
    const { choice } = QUEUE_KINDS.reply.decisions.sort ?? {};
    for (const { value } of choice?.options ?? []) {
      const next = await store(`pick-${value}@streams.example`);
      await decide(next, 'sort', value);
      expect((await read(next)).label).toBe(value);
    }
    expect(choice?.options).toHaveLength(8);
    // One that was settled before is open again, for the worker to do what goes with it now.
    const settled = await store('settled@streams.example');
    await settleReply(app, settled, NOW);
    await decide(settled, 'sort', 'interested');
    expect(await due(settled)).toBe(true);
  });

  it('closes its lead, but not one whose emails have stopped or who has signed up', async () => {
    const { creatorId } = await seedCreator(db.sql, 'closed_creator');
    for (const [status, after] of [
      ['imported', 'not_a_streamer'],
      ['in_sequence', 'not_a_streamer'],
      ['engaged', 'not_a_streamer'],
      ['unsubscribed', 'unsubscribed'],
      ['bounced', 'bounced'],
      ['complained', 'complained'],
      ['signed_up', 'signed_up'],
    ] as const) {
      const leadId = await lead(`close-${status}@streams.example`);
      await db.sql`
        UPDATE leads SET status = ${status},
          creator_id = ${status === 'signed_up' ? creatorId : null} WHERE id = ${leadId}
      `;
      await app.begin((tx) => closeLead(tx, leadId));
      const [row] = await db.sql`SELECT status FROM leads WHERE id = ${leadId}`;
      expect(row, status).toEqual({ status: after });
    }
  });

  it('is settled by a founder who dealt with it, and ends the lead’s sequence', async () => {
    const leadId = await lead('handled@streams.example');
    const [variant] = await db.sql<{ id: string }[]>`
      SELECT id FROM message_variants WHERE step = 'e1' LIMIT 1
    `;
    await db.sql`
      INSERT INTO messages (recipient, lead_id, kind, sequence_step, template_id, variant_id,
                            idempotency_key, sent_at)
      VALUES ('handled@streams.example', ${leadId}, 'sequence', 1, 'lead.e1', ${variant?.id ?? ''},
              ${`sequence:e1:${leadId}`}, ${new Date(NOW.getTime() - 24 * HOUR)}),
             ('handled@streams.example', ${leadId}, 'sequence', 2, 'lead.e2', NULL,
              ${`sequence:e2:${leadId}`}, ${new Date(NOW.getTime() + HOUR)})
    `;
    const id = await store('handled@streams.example');
    await decide(id, 'done');
    expect(await read(id)).toMatchObject({ done: true, label: null });
    expect(await due(id)).toBe(false);
    const [state] = await db.sql`
      SELECT l.status, f.source, f.occurred_at, f.variant_id
      FROM leads l JOIN funnel_events f ON f.subject_id = l.id AND f.event = 'lead.engaged'
      WHERE l.id = ${leadId}
    `;
    // When they wrote, and credited to the email they had had by then.
    expect(state).toEqual({
      status: 'engaged',
      source: 'reply_classifier',
      occurred_at: NOW,
      variant_id: variant?.id,
    });

    // Nobody we know: the item closes, and there is no lead to change.
    const stranger = await store('stranger@paper.example');
    await decide(stranger, 'done');
    expect((await read(stranger)).done).toBe(true);
  });

  it('counts no later than now, whatever the clock of their mail server says', async () => {
    const leadId = await lead('future@streams.example');
    const ahead = { receivedAt: new Date(NOW.getTime() + 3 * HOUR) };
    await decide(await store('future@streams.example', {}, ahead), 'done');
    expect(await engagements(leadId)).toEqual([
      { source: 'reply_classifier', occurred_at: new Date(NOW.getTime() + HOUR) },
    ]);
  });

  it('is a founder’s to read once its job is lost', async () => {
    const id = await store('lost@streams.example');
    const lost = async (at: number) => (await repliesForgotten(app, new Date(at))).includes(id);
    expect(await lost(Date.now() + 3.9 * HOUR)).toBe(false);
    expect(await lost(Date.now() + 4.1 * HOUR)).toBe(true);
    await saveClassification(app, id, { model: 'claude-test', classification: SORTED });
    expect(await lost(Date.now() + 5 * HOUR)).toBe(false);

    const queued = await store('lost-too@streams.example');
    await replyToFounders(app, await read(queued), 'Claude declined to answer', NOW);
    expect(await repliesForgotten(app, new Date(Date.now() + 5 * HOUR))).not.toContain(queued);
  });

  it('holds its lead’s sequence until it is settled', async () => {
    const [inWave] = await db.sql<{ id: string }[]>`
      WITH wave AS (INSERT INTO lead_waves (starts_at) VALUES (${NOW}) RETURNING id)
      INSERT INTO leads (email, email_normalized, import_batch_id, mx_ok, wave_id)
      SELECT 'waits@streams.example', 'waits@streams.example', ${randomUUID()}, true, id FROM wave
      RETURNING id
    `;
    const leadId = inWave?.id ?? '';
    await db.sql`UPDATE leads SET status = 'in_sequence' WHERE id = ${leadId}`;
    await db.sql`
      INSERT INTO messages (recipient, lead_id, kind, sequence_step, template_id, idempotency_key,
                            sent_at)
      VALUES ('waits@streams.example', ${leadId}, 'sequence', 1, 'lead.e1',
              ${`sequence:e1:${leadId}`}, ${new Date(NOW.getTime() - 5 * 24 * HOUR)})
    `;
    const state = () =>
      app.begin(async (tx) => ({
        hold: await sequenceHold(tx, leadId),
        due: (
          await dueSequenceLeads(tx, 2, {
            now: NOW,
            e2AfterE1Days: 4,
            e3AfterE2Days: 4,
            maxAttempts: 3,
            limit: 100,
            withFormDate: false,
          })
        ).some((step) => step.leadId === leadId),
      }));
    expect(await state()).toEqual({ hold: null, due: true });
    const id = await store('waits@streams.example');
    expect(await state()).toEqual({ hold: 'reply', due: false });
    await settleReply(app, id, NOW);
    expect(await state()).toEqual({ hold: null, due: true });
    // A program's mail never held it.
    await store('waits@streams.example', {}, { automatic: 'auto_reply' });
    expect(await state()).toEqual({ hold: null, due: true });
  });

  describe('as a founder reads it', () => {
    const section = async (id: string, heading: string, keys = sealing) =>
      (await replyEvidence(app, keys, id)).find((s) => s.heading === heading);
    const rows = async (id: string, heading: string) =>
      Object.fromEntries(
        ((await section(id, heading))?.rows ?? []).map(({ label, value }) => [
          label,
          Object.values(value)[0],
        ]),
      );

    it('has their words, who they are, and what Claude made of them', async () => {
      await lead('evidence@streams.example');
      const text = '<b>Hi</b>\n\nCount me in: twitch.tv/maya';
      const id = await store('evidence@streams.example', { text, attachments: 2 });
      await saveClassification(app, id, { model: 'claude-test', classification: SORTED });
      expect((await replyEvidence(app, sealing, id)).map((s) => s.heading)).toEqual([
        'What they wrote',
        'The email',
        'What Claude made of it',
      ]);
      expect((await section(id, 'What they wrote'))?.text).toBe(text);
      expect(await rows(id, 'The email')).toEqual({
        From: 'evidence@streams.example',
        Who: 'A lead',
        Subject: 'Re: Hi',
        Received: NOW.toISOString(),
        'Address check': 'Passed',
        'Our emails': 'They still get them',
        'Sign-in email': 'Not sent',
        Files: '2, which we do not keep',
      });
      expect(await rows(id, 'What Claude made of it')).toEqual({
        'How sure': 'Medium',
        'In short': 'They want to join.',
        Channel: 'https://twitch.tv/maya',
      });
      // The queue's own copy has none of it.
      const itemId = await decide(id, 'sort', 'interested');
      const item = await getQueueItem(app, itemId);
      expect(JSON.stringify(item?.evidence)).not.toMatch(/evidence@|twitch|Count me in/);
    });

    it('names the address we write to when they wrote from another', async () => {
      await lead('known@streams.example');
      await unsubscribeAddress(app, 'known@streams.example', { source: 'test', now: NOW });
      const id = await store(
        'manager@agency.example',
        { text: '> Hi', whole: true, quotedFor: ['known@streams.example'] },
        { senderCheck: 'fail' },
      );
      expect(await rows(id, 'The email')).toMatchObject({
        From: 'manager@agency.example',
        Who: 'Nobody we know',
        'Address check': 'Failed: someone else may have written from this address',
        'We wrote to': 'known@streams.example',
        'Our emails': 'Stopped: they want no more',
        Note: 'Only quoted mail was found, so all of it is here',
      });
      // Nothing is said about our emails to someone we never wrote to.
      const stranger = await rows(await store('new@paper.example'), 'The email');
      expect(stranger).not.toHaveProperty('Our emails');
      expect(stranger).not.toHaveProperty('Sign-in email');
      // What nobody has read, or our own rules filed, is not Claude's.
      for (const text of ['Hi', 'Unsubscribe']) {
        const id = await store(`${text.toLowerCase()}@paper.example`, { text });
        expect(await section(id, 'What Claude made of it'), text).toBe(undefined);
      }
    });

    it('says so when nothing was written, when it cannot be opened, and when it is gone', async () => {
      const empty = await store('empty@streams.example', { text: '' });
      expect((await section(empty, 'What they wrote'))?.text).toBe(
        'Nothing: the email has no text.',
      );
      const id = await store('sealed@streams.example');
      expect((await section(id, 'What they wrote', keyring()))?.text).toBe(
        'It cannot be opened with the keys we have.',
      );
      expect((await section(id, 'The email', keyring()))?.rows?.[0]).toEqual({
        label: 'From',
        value: { text: 'sealed@streams.example' },
      });
      for (const gone of [uuidv7(), 'visual']) {
        expect(await replyEvidence(app, sealing, gone)).toEqual([
          { heading: 'What they wrote', text: 'This reply is no longer here.' },
        ]);
      }
    });
  });
});
