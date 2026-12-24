import { randomUUID } from 'node:crypto';

import { REPLY_CHECKS_A_WEEK } from '@sp/config';
import {
  generateKeyEntry,
  parseKeyring,
  uuidv7,
  type Keyring,
  type ReplyClassification,
} from '@sp/domain';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { recordLeadEngaged } from './engagement';
import { decideQueueItem, openQueueItem, openQueueItems } from './founder-queue';
import { filedReplies, openReplyChecks } from './reply-checks';
import { sealReplyWords, SORTED_WITHOUT_CLAUDE } from './reply-record';
import { seedCreator, useMigratedDatabase } from './test-helpers';

const keyring = (): Keyring =>
  parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** A Monday morning, before the founders' digest: one four weeks later for every test. */
let monday = new Date('2026-12-07T05:23:00Z');
const at = (ms: number) => new Date(monday.getTime() + ms);

const said = (over: Partial<ReplyClassification> = {}): ReplyClassification => ({
  category: 'not_a_streamer',
  channel_urls: [],
  question_topics: [],
  confidence: 'high',
  needs_human: false,
  summary: 'Does not stream.',
  ...over,
});

/**
 * Checks on how replies are sorted (plan 11.3, P23), as the app role: which replies come before a
 * founder although Claude was sure of them, how many, what a founder's word on one does, and what
 * the eval reads of them.
 */
describe('checks on how replies are sorted (plan 11.3, P23)', () => {
  const db = useMigratedDatabase();
  const sealing = keyring();
  let app: postgres.Sql;
  let ada = '';

  beforeAll(async () => {
    app = postgres(db.url, {
      max: 6,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    ({ userId: ada } = await seedCreator(db.sql, 'ada_f'));
    await db.sql`INSERT INTO founders (user_id) VALUES (${ada})`;
  });
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });
  beforeEach(async () => {
    monday = at(28 * DAY);
    await db.sql`DELETE FROM founder_queue_items WHERE status = 'open'`;
    await db.sql`DELETE FROM inbound_replies`;
  });

  let people = 0;
  const lead = async (status = 'engaged') => {
    people += 1;
    const email = `person-${people}@streams.example`;
    const [row] = await db.sql<{ id: string }[]>`
      INSERT INTO leads (email, email_normalized, import_batch_id, mx_ok, status)
      VALUES (${email}, ${email}, ${randomUUID()}, true, ${status}) RETURNING id
    `;
    return { id: row?.id ?? '', email };
  };
  /** A stored reply: one that Claude sorted and code dealt with, unless told otherwise. */
  const reply = async (
    row: {
      leadId?: string | null;
      creatorId?: string | null;
      receivedAt?: Date;
      settledAt?: Date | null;
      model?: string | null;
      classification?: ReplyClassification | null;
      label?: string | null;
      text?: string;
      keys?: Keyring;
    } = {},
  ): Promise<string> => {
    const id = uuidv7();
    const receivedAt = row.receivedAt ?? at(-DAY);
    const sealed = sealReplyWords(row.keys ?? sealing, id, {
      subject: 'Re: About the revenue',
      text: row.text ?? 'I do not stream.',
      whole: false,
      attachments: 0,
      quotedFor: [],
    });
    const classification = row.classification === undefined ? said() : row.classification;
    const model = row.model === undefined ? 'a-model' : row.model;
    await db.sql`
      INSERT INTO inbound_replies (id, sender, lead_id, creator_id, provider_message_id,
        body_encrypted, body_key_version, classification, model, human_label, received_at, settled_at)
      VALUES (${id}, 'person@streams.example', ${row.leadId ?? null}, ${row.creatorId ?? null},
        ${`test:${id}`}, ${sealed.ciphertext}, ${sealed.keyVersion},
        ${classification ? db.sql.json({ ...classification }) : null}, ${model},
        ${row.label ?? null}, ${receivedAt},
        ${row.settledAt === undefined ? receivedAt : row.settledAt})
    `;
    return id;
  };
  const many = (count: number, row: Parameters<typeof reply>[0] = {}) =>
    Promise.all(Array.from({ length: count }, () => reply(row)));
  /** The replies that a founder is asked to check. */
  const asked = async () => {
    const { items } = await openQueueItems(app, { limit: 100 });
    return items
      .filter(({ kind }) => kind === 'reply_check')
      .map(({ subject }) => subject.replace('inbound_reply:', ''))
      .sort();
  };
  const stored = async (id: string) => {
    const [row] = await db.sql<{ human_label: string | null; settled_at: Date | null }[]>`
      SELECT human_label, settled_at FROM inbound_replies WHERE id = ${id}
    `;
    return row;
  };

  describe('which come', () => {
    it('are the ones that Claude sorted and code dealt with, of the last week', async () => {
      const seen = await reply();
      await openQueueItem(app, {
        kind: 'reply',
        subject: `inbound_reply:${seen}`,
        evidence: { why: 'Claude is not sure about it', category: 'other', topics: [] },
        now: at(-DAY),
      });
      await reply({ settledAt: null });
      await reply({ label: 'question' });
      await reply({ classification: null, model: null });
      for (const model of Object.values(SORTED_WITHOUT_CLAUDE)) await reply({ model });
      await reply({ receivedAt: at(-8 * DAY) });
      const wanted = [
        await reply({ classification: said({ category: 'unsubscribe' }) }),
        await reply({ classification: said({ category: 'auto_reply' }), receivedAt: at(-6 * DAY) }),
        await reply(),
      ];

      expect(await openReplyChecks(app, monday)).toBe(3);
      expect(await asked()).toEqual([...wanted].sort());
      const { items } = await openQueueItems(app, { limit: 100 });
      const item = items.find(
        ({ kind, subject }) => kind === 'reply_check' && subject.endsWith(wanted[0] ?? ''),
      );
      // Only the category: whose reply it is, and what it says, stays where it is sealed.
      expect(item).toMatchObject({ urgent: false, rule: null });
      expect(item?.evidence).toEqual({ category: 'unsubscribe' });
    });

    it('are so many a week, however often and however many at once it looks', async () => {
      await many(12);
      const opened = await Promise.all(
        Array.from({ length: 4 }, () => openReplyChecks(app, monday)),
      );
      expect(opened.reduce((sum, count) => sum + count, 0)).toBe(REPLY_CHECKS_A_WEEK);
      const first = await asked();
      expect(first).toHaveLength(REPLY_CHECKS_A_WEEK);
      // Decided or not, this week has had its checks.
      const { items } = await openQueueItems(app, { limit: 100 });
      for (const { id } of items.slice(1)) {
        await decideQueueItem(app, id, { founderId: ada, decision: 'skip', now: at(HOUR) });
      }

      // The next week starts on Monday at midnight, UTC, and asks about others.
      await many(6, { receivedAt: at(5 * DAY) });
      const midnight = new Date(
        `${at(7 * DAY)
          .toISOString()
          .slice(0, 10)}T00:00:00Z`,
      );
      expect(await openReplyChecks(app, new Date(midnight.getTime() - 1))).toBe(0);
      // The one that still waits counts, so they never pile up.
      expect(await openReplyChecks(app, midnight)).toBe(REPLY_CHECKS_A_WEEK - 1);
      const second = await asked();
      expect(second).toHaveLength(REPLY_CHECKS_A_WEEK);
      expect(second.filter((id) => first.includes(id))).toHaveLength(1);
    });

    it('are topped up while a quiet week goes on', async () => {
      expect(await openReplyChecks(app, monday)).toBe(0);
      await many(2);
      expect(await openReplyChecks(app, at(DAY))).toBe(2);
      expect(await openReplyChecks(app, at(2 * DAY))).toBe(0);
      await many(4, { receivedAt: at(2 * DAY) });
      expect(await openReplyChecks(app, at(3 * DAY))).toBe(REPLY_CHECKS_A_WEEK - 2);
    });

    it('are picked at random', async () => {
      await many(40);
      await openReplyChecks(app, monday);
      const first = await asked();
      await db.sql`DELETE FROM founder_queue_items WHERE status = 'open'`;
      await openReplyChecks(app, monday);
      // The same five of forty come twice in one run of 658,008.
      expect(await asked()).not.toEqual(first);
    });
  });

  describe('what a founder’s word does', () => {
    const check = async (row: Parameters<typeof reply>[0] = {}) => {
      const id = await reply(row);
      await openReplyChecks(app, monday);
      const { items } = await openQueueItems(app, { limit: 100 });
      const item = items.find(({ subject }) => subject === `inbound_reply:${id}`);
      return { id, item: item?.id ?? '' };
    };
    const decide = (item: string, decision: string, choice?: string) =>
      decideQueueItem(app, item, {
        founderId: ada,
        decision,
        ...(choice ? { choice } : {}),
        now: at(HOUR),
      });

    it('files the reply where Claude did, and leaves nothing to do again', async () => {
      const { id, item } = await check();
      await decide(item, 'confirm');
      expect(await stored(id)).toEqual({ human_label: 'not_a_streamer', settled_at: at(-DAY) });
    });

    it('files it elsewhere, for the worker to act on', async () => {
      const { id, item } = await check();
      await decide(item, 'sort', 'question');
      expect(await stored(id)).toEqual({ human_label: 'question', settled_at: null });
      // Picking the category it has is the same as confirming it.
      const same = await check();
      await decide(same.item, 'sort', 'not_a_streamer');
      expect(await stored(same.id)).toEqual({
        human_label: 'not_a_streamer',
        settled_at: at(-DAY),
      });
    });

    it('files nothing when they leave it', async () => {
      const { id, item } = await check();
      await decide(item, 'skip');
      expect(await stored(id)).toEqual({ human_label: null, settled_at: at(-DAY) });
    });

    it('takes no category that does not exist', async () => {
      const { id, item } = await check();
      await expect(decide(item, 'sort')).rejects.toMatchObject({ code: 'choice_needed' });
      await expect(decide(item, 'sort', 'spam')).rejects.toMatchObject({ code: 'choice_needed' });
      expect(await stored(id)).toEqual({ human_label: null, settled_at: at(-DAY) });
    });
  });

  describe('what founders filed, for the eval', () => {
    it('is every reply with a founder’s category, the oldest first, with its words', async () => {
      await reply({ text: 'Nobody filed this one.' });
      const second = await reply({ label: 'question', text: 'How much?', receivedAt: at(HOUR) });
      const unsure = said({ category: 'other', confidence: 'low' });
      const first = await reply({
        label: 'hostile',
        text: 'Go away 🎮',
        receivedAt: at(0),
        settledAt: null,
        classification: unsure,
      });
      const both = { stage: 'stranger', subject: 'Re: About the revenue' };
      expect(await filedReplies(app, sealing)).toEqual({
        unopened: 0,
        replies: [
          {
            ...both,
            id: first,
            category: 'hostile',
            text: 'Go away 🎮',
            said: { model: 'a-model', output: unsure },
          },
          {
            ...both,
            id: second,
            category: 'question',
            text: 'How much?',
            said: { model: 'a-model', output: said() },
          },
        ],
      });
    });

    it('tells what Claude said only where Claude said something', async () => {
      await reply({ label: 'other', model: null, classification: null });
      for (const model of Object.values(SORTED_WITHOUT_CLAUDE)) {
        await reply({ label: 'other', model });
      }
      const { replies } = await filedReplies(app, sealing);
      expect(replies).toHaveLength(1 + Object.keys(SORTED_WITHOUT_CLAUDE).length);
      expect(replies.every((one) => one.said === null)).toBe(true);
    });

    it('tells the stage they were at when they wrote, not what followed from it', async () => {
      const stageOf = async (row: Parameters<typeof reply>[0]) => {
        const id = await reply({ label: 'interested', receivedAt: at(0), ...row });
        const { replies } = await filedReplies(app, sealing);
        return replies.find((one) => one.id === id)?.stage;
      };
      expect(await stageOf({})).toBe('stranger');
      const { creatorId } = await seedCreator(db.sql, 'maya_s');
      expect(await stageOf({ creatorId })).toBe('signed_up');

      // Engaged by this very reply, and before it.
      const now = await lead();
      const engage = (leadId: string, when: Date) =>
        recordLeadEngaged(app, { leadId, now: when, source: 'reply_classifier' });
      await engage(now.id, at(0));
      expect(await stageOf({ leadId: now.id })).toBe('invited');
      const before = await lead();
      await engage(before.id, at(-HOUR));
      expect(await stageOf({ leadId: before.id })).toBe('engaged');

      // Stopped by this very reply, and before it.
      const suppress = (email: string, when: Date) => app`
        INSERT INTO suppressions (email_normalized, reason, source, created_at)
        VALUES (${email}, 'unsubscribe', 'reply_classifier', ${when})
      `;
      const stopped = await lead('unsubscribed');
      await suppress(stopped.email, at(1));
      expect(await stageOf({ leadId: stopped.id })).toBe('invited');
      const gone = await lead('unsubscribed');
      await suppress(gone.email, at(-HOUR));
      expect(await stageOf({ leadId: gone.id })).toBe('closed');

      // Closed by an earlier reply, which counts as engagement too.
      const closed = await lead('not_a_streamer');
      await engage(closed.id, at(-DAY));
      await reply({ leadId: closed.id, receivedAt: at(-DAY) });
      expect(await stageOf({ leadId: closed.id })).toBe('closed');
    });

    it('counts what it cannot open with the keys it has', async () => {
      await reply({ label: 'other' });
      await reply({ label: 'other', keys: keyring() });
      const { replies, unopened } = await filedReplies(app, sealing);
      expect(replies).toHaveLength(1);
      expect(unopened).toBe(1);
    });
  });
});
