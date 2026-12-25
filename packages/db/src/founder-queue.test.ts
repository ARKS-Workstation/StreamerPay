import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { REFUND_REVIEW_DAYS } from '@sp/config';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { withAudit } from './audit';
import { issueConsoleInvite } from './console';
import {
  applyQueueRules,
  clearQueueItem,
  decidedQueueItems,
  decideQueueItem,
  digestWeek,
  foundersAwaitingDigest,
  getQueueItem,
  openQueueItem,
  openQueueItems,
  queueDigest,
  QueueError,
  queueItemTitle,
  recordFounderDigest,
  urgentQueueItems,
} from './founder-queue';
import {
  clip,
  QUEUE_KINDS,
  queueKind,
  type FounderQueueKind,
  type QueueEvidence,
  type QueueKinds,
} from './queue-kinds';
import { FOUNDER_QUEUE_KINDS } from './schema/monitoring';
import { asApp, seedPaidOrder, useMigratedDatabase } from './test-helpers';

const ORDER = '01890a5d-ac96-774b-bcce-b302099a8057';
const FACTS = [
  { label: 'Orders', value: { text: '14 typed codes in an hour' } },
  { label: 'Code', value: { code: 'MAYA' } },
  { label: 'Held', value: { cents: 2540 } },
  { label: 'First seen', value: { at: '2027-03-01T09:00:00Z' } },
];

/** One item of every kind, as the tasks that open them will. */
const SAMPLES: { [K in FounderQueueKind]: { subject: string; evidence: QueueEvidence[K] } } = {
  fraud_flag: {
    subject: `order:${ORDER}`,
    evidence: { summary: 'Typed codes far from the live window', facts: FACTS },
  },
  review_refund: {
    subject: `refund:${ORDER}`,
    evidence: {
      order_id: ORDER,
      game: 'Horror',
      amount_cents: 2699,
      paid_at: '2027-03-01T09:00:00Z',
      path: 'not_working',
      minutes_played: 12,
      earlier_refunds: 0,
      flagged: false,
      message: 'It crashes on the loading screen.',
      attached: [{ heading: 'Crash log', text: 'EXCEPTION_ACCESS_VIOLATION\nat 0x0' }],
    },
  },
  reply: {
    subject: `inbound_reply:${ORDER}`,
    evidence: { why: 'A question we have no answer for', category: 'question', topics: ['tax'] },
  },
  reply_check: {
    subject: `inbound_reply:${ORDER}`,
    evidence: { category: 'not_a_streamer' },
  },
  email_unblock: {
    subject: `inbound_reply:${ORDER}`,
    evidence: { because: 'bounce' },
  },
  payee_check: {
    subject: `payout_profile:${ORDER}`,
    evidence: { listed: 'DOE, John Michael' },
  },
  new_details: {
    subject: `payout_profile:${ORDER}`,
    evidence: {
      reasons: [{ why: 'new_sign_in', at: '2027-03-01T09:00:00Z', provider: 'google' }],
    },
  },
  payee_hold: {
    subject: `sanctions_match:${ORDER}`,
    evidence: { reason: 'sanctions_match', unreached: false },
  },
  reconciliation: {
    subject: 'stripe:txn_1',
    evidence: { side: 'stripe', summary: 'A charge with no order', facts: FACTS },
  },
  partial_refund: {
    subject: 'stripe:re_1',
    evidence: { order_id: ORDER, cause: 'refund', amount_cents: 1000, total_cents: 2699 },
  },
  support: {
    subject: `support_thread:${ORDER}`,
    evidence: { topic: 'not_working', game: 'Horror game', again: false, flag: null },
  },
  failed_refund: {
    subject: `refund:${ORDER}`,
    evidence: {
      order_id: ORDER,
      game: 'Horror',
      cause: 'asked',
      amount_cents: 2999,
      total_cents: 2999,
      why: 'lost_or_stolen_card',
      failed_at: '2027-03-04T20:00:00.000Z',
    },
  },
  identity_check: {
    subject: `referral:${ORDER}`,
    evidence: { match: 'ip', held_cents: 381, facts: [] },
  },
  invariant: {
    subject: 'invariant:one_group_per_order',
    evidence: { summary: 'A paid order has two groups', facts: FACTS },
  },
  variant_harm: {
    subject: `message_variant:${ORDER}`,
    evidence: {
      subject: 'Your code is ready',
      what: ['harmed'],
      own: { sends: 42, harmed: 5, paused: 0 },
      others: { sends: 120, harmed: 3, paused: 1 },
      since: null,
      until: '2027-02-26T09:00:00.000Z',
    },
  },
  account_case: {
    subject: `account_case:${ORDER}`,
    evidence: { page: '@maya', waits: 'fix_over' },
  },
  licence_case: {
    subject: `licence_case:${ORDER}`,
    evidence: { game: 'Horror game', breach: 'copies' },
  },
  alert: {
    subject: 'alert:sending_domain',
    evidence: { summary: 'The sending domain has a new owner', facts: [] },
  },
};
const KINDS = Object.keys(SAMPLES) as FounderQueueKind[];
const FORMAT = { money: (cents: number) => `${cents} cents`, date: (iso: string) => iso };
const DAY = 24 * 3600 * 1000;

describe('the founder queue (plan 14.2, P36)', () => {
  const db = useMigratedDatabase();
  let app: postgres.Sql;
  let ada = '';
  let bo = '';
  let clockMs = Date.parse('2027-03-01T09:00:00Z');
  const now = () => new Date(clockMs);
  const later = (ms: number) => {
    clockMs += ms;
    return now();
  };

  beforeAll(async () => {
    app = postgres(db.url, {
      prepare: false,
      max: 6,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    ({ userId: ada } = await issueConsoleInvite(db.sql, { email: 'ada@example.test', now: now() }));
    ({ userId: bo } = await issueConsoleInvite(db.sql, { email: 'bo@example.test', now: now() }));
    // The wording that the sample of its kind is about: retiring it needs it to be there.
    await db.sql`
      INSERT INTO message_variants (id, step, slot, subject_template, preheader_template,
                                    body_template)
      VALUES (${ORDER}, 'sample', 1, 'Your code is ready', 'It is inside.', 'First.')
    `;
  });
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });

  const open = <K extends FounderQueueKind>(
    kind: K,
    change: { subject?: string; evidence?: Partial<QueueEvidence[K]> } = {},
    kinds?: QueueKinds,
  ) =>
    openQueueItem(
      app,
      {
        kind,
        subject: change.subject ?? SAMPLES[kind].subject,
        evidence: { ...SAMPLES[kind].evidence, ...change.evidence },
        now: now(),
      },
      kinds,
    );
  /** A subject nothing else in this file uses. */
  const fresh = (kind: FounderQueueKind) =>
    `${QUEUE_KINDS[kind].subjects[0] ?? ''}:${randomUUID()}`;
  const audits = (id: string) =>
    db.sql<{ actor: string; action: string; before: unknown; after: unknown; reason: string }[]>`
      SELECT actor, action, before, after, reason FROM audit_log
      WHERE entity = ${`founder_queue_item:${id}`} ORDER BY at, id
    `;
  const refusal = (promise: Promise<unknown>) =>
    promise.then(
      () => null,
      (error: unknown) => (error instanceof QueueError ? error : Promise.reject(error as Error)),
    );

  /** A real refund request on the review path, for the rule that reads the tables. */
  const refundRequest = async (name: string) => {
    const order = await seedPaidOrder(db.sql, name);
    const [refund] = await db.sql<{ id: string }[]>`
      INSERT INTO refunds (order_id, amount_cents, path) VALUES (${order.orderId}, 2699, 'review')
      RETURNING id
    `;
    return { orderId: order.orderId, subject: `refund:${refund?.id ?? ''}` };
  };

  describe('what can be in it', () => {
    it('takes every kind the table allows, each with its evidence, rule and decisions', async () => {
      const [check] = await db.sql<{ definition: string }[]>`
        SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
        WHERE conname = 'founder_queue_items_kind_check'
      `;
      const allowed = [...(check?.definition ?? '').matchAll(/'([a-z_]+)'::text/g)].map(
        (m) => m[1],
      );
      expect(allowed.sort()).toEqual([...FOUNDER_QUEUE_KINDS].sort());
      expect(Object.keys(QUEUE_KINDS).sort()).toEqual([...FOUNDER_QUEUE_KINDS].sort());

      for (const kind of KINDS) {
        const { id, opened } = await open(kind);
        expect(opened).toBe(true);
        const item = await getQueueItem(app, id);
        // P36: only a review-path refund decides itself; everything else stays held or waits.
        expect(item, kind).toMatchObject({
          kind,
          subject: SAMPLES[kind].subject,
          openedAt: now(),
          outcome: null,
          rule:
            kind === 'review_refund'
              ? { decision: 'approve', at: new Date(clockMs + REFUND_REVIEW_DAYS * DAY) }
              : null,
        });
        const definition = QUEUE_KINDS[kind];
        expect(definition.title(item?.evidence).length, kind).toBeGreaterThan(5);
        // What it is about is on the page: from the evidence, or read as the item opens.
        const sections = definition.show(item?.evidence);
        expect(sections.length > 0 || definition.detail !== null, kind).toBe(true);
        expect(Object.keys(definition.decisions).length, kind).toBeGreaterThan(0);
        for (const decision of Object.values(definition.decisions)) {
          expect(decision.says(item?.evidence, FORMAT), kind).toMatch(/^[A-Z].*\.$/s);
        }
      }
      expect((await openQueueItems(app)).total).toBe(KINDS.length);
      // The urgent ones come first, then the one with a rule.
      const { items } = await openQueueItems(app, { limit: 3 });
      expect(items.map(({ kind }) => kind)).toEqual([
        ...['email_unblock', 'new_details', 'review_refund'],
      ]);
      await decideQueueItem(app, items[0]?.id ?? '', { founderId: ada, decision: 'done' });
      await decideQueueItem(app, items[1]?.id ?? '', { founderId: ada, decision: 'own' });
    });

    it('says in each decision what happens, with the amounts', () => {
      const { decisions } = QUEUE_KINDS.review_refund;
      const { evidence } = SAMPLES.review_refund;
      expect(decisions['approve']?.says(evidence, FORMAT)).toBe(
        'The buyer gets 2699 cents back on their card, and Horror leaves their library.',
      );
      expect(decisions['decline']).toMatchObject({ destructive: true, reason: 'required' });
      expect(QUEUE_KINDS.review_refund.show(evidence).map((s) => s.heading)).toEqual([
        'The request',
        'What the buyer wrote',
        'Crash log',
      ]);
    });

    it('refuses evidence that is not the kind’s own, and a subject it cannot be about', async () => {
      await expect(
        open('partial_refund', {
          subject: fresh('partial_refund'),
          evidence: { buyer_email: 'buyer@example.test' } as never,
        }),
      ).rejects.toThrow(/buyer_email/);
      await expect(
        open('partial_refund', {
          subject: fresh('partial_refund'),
          evidence: { amount_cents: 10.5 },
        }),
      ).rejects.toThrow(/amount_cents/);
      await expect(open('reply', { subject: `order:${ORDER}` })).rejects.toThrow(
        /a reply item cannot be about "order"/,
      );
      await expect(open('reply', { subject: 'inbound_reply:' })).rejects.toThrow(/cannot be about/);
      await expect(open('reply', { subject: 'nothing' })).rejects.toThrow(/cannot be about/);
    });

    it('keeps an item whatever a stranger wrote in its evidence', async () => {
      const { id } = await open('review_refund', {
        subject: fresh('review_refund'),
        evidence: {
          message: `${'😀'.repeat(20_000)}\u0000 \ud800 <img src=x onerror=alert(1)>`,
          game: 'Horror\n\n  Second   line',
        },
      });
      const evidence = (await getQueueItem(app, id))?.evidence as QueueEvidence['review_refund'];
      expect(evidence.message).toHaveLength(20_000 - 1);
      expect(evidence.message?.endsWith('😀…')).toBe(true);
      expect(evidence.game).toBe('Horror Second line');
      expect(clip('abc', 3)).toBe('abc');
      expect(clip('abcd', 3)).toBe('ab…');

      // Evidence stored before a schema changed still has its line in the list.
      await db.sql`
        INSERT INTO founder_queue_items (kind, subject, evidence)
        VALUES ('invariant', 'invariant:old', '{"from_before": true}')
      `;
      const old = (await openQueueItems(app)).items.find((i) => i.subject.endsWith(':old'));
      expect(old && queueItemTitle(old)).toBe('Ledger check');
    });

    it('names a task that is still open for each kind whose decisions only record', async () => {
      const progress = await readFile(
        fileURLToPath(new URL('../../../docs/PROGRESS.md', import.meta.url)),
        'utf8',
      );
      const recording = KINDS.filter((kind) => QUEUE_KINDS[kind].effectIn);
      for (const kind of recording) {
        const task = QUEUE_KINDS[kind].effectIn ?? '';
        expect(
          progress.includes(`- [ ] **${task}** `),
          `${kind}: ${task} is done, so its decisions must act now (apply) and effectIn must go`,
        ).toBe(true);
      }
    });
  });

  describe('opening', () => {
    it('opens one item however often, or however many at once, it is asked', async () => {
      const subject = fresh('support');
      const opened = await Promise.all(
        Array.from({ length: 6 }, () => open('support', { subject })),
      );
      expect(new Set(opened.map((o) => o.id)).size).toBe(1);
      expect(opened.filter((o) => o.opened)).toHaveLength(1);
      expect(await open('support', { subject })).toEqual({ id: opened[0]?.id, opened: false });
    });

    it('opens again for a thing that recurs, and never for one event', async () => {
      const thread = fresh('support');
      const first = await open('support', { subject: thread });
      await decideQueueItem(app, first.id, { founderId: ada, decision: 'close', now: now() });
      const second = await open('support', { subject: thread });
      expect(second.opened).toBe(true);
      expect(second.id).not.toBe(first.id);

      // A daily job that meets the same Stripe item again leaves it explained.
      const charge = fresh('reconciliation');
      const item = await open('reconciliation', { subject: charge });
      await decideQueueItem(app, item.id, {
        founderId: ada,
        decision: 'explain',
        reason: 'A test charge from the setup',
        now: now(),
      });
      expect(await open('reconciliation', { subject: charge })).toEqual({
        id: item.id,
        opened: false,
      });
    });

    it('joins the caller’s transaction: rolled back with it, nothing is opened', async () => {
      const subject = fresh('invariant');
      await expect(
        app.begin(async (tx) => {
          await openQueueItem(tx, {
            kind: 'invariant',
            subject,
            evidence: SAMPLES.invariant.evidence,
            now: now(),
          });
          throw new Error('the caller failed');
        }),
      ).rejects.toThrow('the caller failed');
      expect(await db.sql`SELECT 1 FROM founder_queue_items WHERE subject = ${subject}`).toEqual(
        [],
      );
    });

    it('marks legal and press replies urgent, and no other replies', async () => {
      const opened: string[] = [];
      for (const topics of [['legal'], ['press', 'tax'], ['money_dispute'], []]) {
        later(1);
        const { id } = await open('reply', { subject: fresh('reply'), evidence: { topics } });
        opened.push(id);
      }
      // Two that were opened in one millisecond have no order of their own.
      const urgent = await urgentQueueItems(app);
      expect(urgent.map(({ id }) => id).sort()).toEqual(opened.slice(0, 2).sort());
      expect(urgent.map((item) => queueItemTitle(item)).sort()).toEqual([
        'Legal reply',
        'Reply from the press',
      ]);
      // They are at the top of the list, above the refund with a deadline.
      expect(
        (await openQueueItems(app, { limit: 3 })).items.map((item) => [item.kind, item.urgent]),
      ).toEqual([
        ['reply', true],
        ['reply', true],
        ['review_refund', false],
      ]);
      await decideQueueItem(app, opened[0] ?? '', { founderId: ada, decision: 'done' });
      expect((await urgentQueueItems(app)).map((item) => item.id)).toEqual(opened.slice(1, 2));
    });
  });

  describe('a founder decides', () => {
    it('once, with the audit row in the same transaction', async () => {
      const { id } = await open('partial_refund', { subject: fresh('partial_refund') });
      const at = later(1000);
      const outcome = await decideQueueItem(app, id, {
        founderId: ada,
        decision: 'keep_held',
        reason: '  Asked the buyer  ',
        now: at,
      });
      expect(outcome).toEqual({
        by: 'founder',
        founderEmail: 'ada@example.test',
        decision: 'keep_held',
        choice: null,
        at,
      });
      const subject = (await getQueueItem(app, id))?.subject;
      expect(await audits(id)).toEqual([
        {
          actor: `founder:${ada}`,
          action: 'founder_queue.decide',
          before: { status: 'open' },
          after: { status: 'resolved', kind: 'partial_refund', subject, decision: 'keep_held' },
          reason: 'Asked the buyer',
        },
      ]);
      expect(await getQueueItem(app, id)).toMatchObject({ outcome, reason: 'Asked the buyer' });
      expect((await decidedQueueItems(app, { limit: 1 })).map((item) => item.id)).toEqual([id]);

      // Again, by anyone: the first decision stands, and the second hears what it was.
      const again = await refusal(
        decideQueueItem(app, id, { founderId: bo, decision: 'keep_held', now: later(1000) }),
      );
      expect(again).toMatchObject({ code: 'already_decided', outcome });
      expect(await audits(id)).toHaveLength(1);
    });

    it('only as the kind allows', async () => {
      const { id } = await open('fraud_flag', { subject: `creator:${randomUUID()}` });
      const attempt = (input: Partial<Parameters<typeof decideQueueItem>[2]>) =>
        refusal(decideQueueItem(app, id, { founderId: ada, decision: 'release', ...input }));
      expect(await attempt({ decision: 'approve' })).toMatchObject({ code: 'unknown_decision' });
      expect(await attempt({ decision: 'toString' })).toMatchObject({ code: 'unknown_decision' });
      expect(await attempt({ decision: 'confirm' })).toMatchObject({ code: 'reason_needed' });
      expect(await attempt({ decision: 'confirm', reason: '   ' })).toMatchObject({
        code: 'reason_needed',
      });
      expect(await attempt({ choice: 'release' })).toMatchObject({ code: 'choice_needed' });
      for (const missing of ['nothing', randomUUID(), '']) {
        expect(
          await refusal(
            decideQueueItem(app, missing, { founderId: ada, decision: 'release', now: now() }),
          ),
        ).toMatchObject({ code: 'not_found' });
        expect(await getQueueItem(app, missing)).toBeNull();
      }
      expect(await audits(id)).toEqual([]);
      expect((await getQueueItem(app, id))?.outcome).toBeNull();
    });

    it('and nobody else: not another user, not a founder whose account is gone', async () => {
      const { id } = await open('invariant', { subject: fresh('invariant') });
      const [fan] = await db.sql<{ id: string }[]>`
        INSERT INTO users (email, email_normalized) VALUES ('fan@example.test', 'fan@example.test')
        RETURNING id
      `;
      const { userId: gone } = await issueConsoleInvite(db.sql, {
        email: 'gone@example.test',
        now: now(),
      });
      await db.sql`UPDATE users SET deleted_at = now() WHERE id = ${gone}`;
      for (const founderId of [fan?.id ?? '', gone]) {
        await expect(
          decideQueueItem(app, id, { founderId, decision: 'resolve', reason: 'x', now: now() }),
        ).rejects.toThrow(/only a founder decides a queue item/);
      }
      expect(await audits(id)).toEqual([]);
    });

    it('with one winner when two decide at once', async () => {
      for (let round = 0; round < 5; round += 1) {
        const { id } = await open('fraud_flag', { subject: `code:${randomUUID()}` });
        const results = await Promise.all([
          refusal(decideQueueItem(app, id, { founderId: ada, decision: 'release', now: now() })),
          refusal(
            decideQueueItem(app, id, {
              founderId: bo,
              decision: 'confirm',
              reason: 'Same card on nine orders',
              now: now(),
            }),
          ),
        ]);
        expect(results.map((r) => r?.code ?? 'decided').sort()).toEqual([
          'already_decided',
          'decided',
        ]);
        const rows = await audits(id);
        expect(rows).toHaveLength(1);
        // The loser was told the decision that stands.
        const decision = (await getQueueItem(app, id))?.outcome?.decision;
        expect(results.find((r) => r)?.outcome?.decision).toBe(decision);
        expect((rows[0]?.after as { decision: string }).decision).toBe(decision);
      }
    });

    it('through a server whose clock is behind, still after the item opened', async () => {
      const { id } = await open('support', { subject: fresh('support') });
      const outcome = await decideQueueItem(app, id, {
        founderId: ada,
        decision: 'close',
        now: new Date(clockMs - 5 * 60_000),
      });
      expect(outcome.at).toEqual(now());
    });
  });

  describe('what a decision does', () => {
    const sent = z.strictObject({ note: z.string() });
    /** A kind a later task could add: it asks a question and changes a row. */
    const kinds: QueueKinds = {
      ...QUEUE_KINDS,
      alert: queueKind({
        label: 'Rename',
        subjects: ['alert'],
        once: false,
        evidence: sent,
        title: ({ note }) => note,
        show: ({ note }) => [{ heading: 'Note', text: note }],
        rule: { decision: 'keep', days: () => 1 },
        decisions: {
          keep: {
            label: 'Keep',
            done: 'Kept',
            says: () => 'Nothing changes.',
            reason: 'optional',
            apply: async ({ tx, evidence, founderId }) => {
              if (evidence.note === 'broken') throw new Error('the change failed');
              await tx`UPDATE publishers SET name = ${evidence.note} WHERE is_group`;
              return { by: founderId ? 'a founder' : 'the rule' };
            },
          },
          rename: {
            label: 'Rename',
            done: 'Renamed',
            says: () => 'The publisher gets the name you pick.',
            reason: 'optional',
            choice: {
              label: 'Name',
              options: [
                { value: 'group_a', label: 'Group A', says: 'Group A it is.' },
                { value: 'group_b', label: 'Group B', says: 'Group B it is.' },
              ],
              initial: () => null,
            },
            apply: async ({ tx, choice, itemId, subject, subjectId, now: at }) => {
              await tx`UPDATE publishers SET name = ${choice} WHERE is_group`;
              return { itemId, subject, subjectId, at: at.toISOString() };
            },
          },
        },
      }),
    };
    const publisher = async () =>
      (await db.sql<{ name: string }[]>`SELECT name FROM publishers WHERE is_group`)[0]?.name;
    const openNote = (note: string) =>
      openQueueItem(
        app,
        {
          kind: 'alert',
          subject: `alert:${randomUUID()}`,
          evidence: { note } as never,
          now: now(),
        },
        kinds,
      );

    it('happens in the deciding transaction, with its answer and result in the audit row', async () => {
      const { id } = await openNote('a note');
      expect(
        await refusal(decideQueueItem(app, id, { founderId: ada, decision: 'rename' }, kinds)),
      ).toMatchObject({ code: 'choice_needed' });
      expect(
        await refusal(
          decideQueueItem(
            app,
            id,
            { founderId: ada, decision: 'rename', choice: 'group_c' },
            kinds,
          ),
        ),
      ).toMatchObject({ code: 'choice_needed' });
      const outcome = await decideQueueItem(
        app,
        id,
        { founderId: ada, decision: 'rename', choice: 'group_b', now: later(1000) },
        kinds,
      );
      expect(outcome).toMatchObject({ decision: 'rename', choice: 'group_b' });
      expect(await publisher()).toBe('group_b');
      const subject = (await getQueueItem(app, id))?.subject ?? '';
      expect((await audits(id))[0]?.after).toEqual({
        status: 'resolved',
        kind: 'alert',
        subject,
        decision: 'rename',
        choice: 'group_b',
        itemId: id,
        subjectId: subject.slice('alert:'.length),
        at: now().toISOString(),
      });
    });

    it('or fails with the decision: the item stays open and nothing is recorded', async () => {
      const before = await publisher();
      const { id } = await openNote('broken');
      await expect(
        decideQueueItem(app, id, { founderId: ada, decision: 'keep' }, kinds),
      ).rejects.toThrow('the change failed');
      expect(await publisher()).toBe(before);
      expect((await getQueueItem(app, id))?.outcome).toBeNull();
      expect(await audits(id)).toEqual([]);

      // The rule's own failure holds up no other item, and is tried again.
      const good = await openNote('Named by the rule');
      const run = await applyQueueRules(app, later(DAY), { kinds });
      expect(run.decided).toEqual([{ id: good.id, kind: 'alert', decision: 'keep' }]);
      expect(run.failures).toHaveLength(1);
      expect(await publisher()).toBe('Named by the rule');
      expect((await audits(good.id))[0]).toMatchObject({
        actor: 'system:founder_queue',
        after: { by: 'the rule' },
      });
      await decideQueueItem(
        app,
        id,
        { founderId: ada, decision: 'rename', choice: 'group_a', now: now() },
        kinds,
      );
    });

    it('is checked when a kind is defined', () => {
      const define = (change: object) => () =>
        queueKind({
          label: 'Odd',
          subjects: ['alert'],
          once: false,
          evidence: sent,
          title: () => 'Odd',
          show: () => [],
          decisions: {
            go: { label: 'Go', done: 'Gone', says: () => 'It goes.', reason: 'optional' },
          },
          ...change,
        });
      expect(define({})).not.toThrow();
      expect(define({ rule: { decision: 'stop', days: () => 1 } })).toThrow(
        /a decision it does not offer/,
      );
      expect(
        define({
          decisions: {
            'Go:now': { label: 'Go', done: 'Gone', says: () => 'It goes.', reason: 'optional' },
          },
        }),
      ).toThrow(/is not a decision name/);
    });
  });

  describe('the rule decides at the deadline (P36 part 1)', () => {
    it('approves a refund after three days, not a moment before, and only once', async () => {
      const { subject, orderId } = await refundRequest('rule_a');
      const { id } = await open('review_refund', { subject, evidence: { order_id: orderId } });
      const deadline = new Date(clockMs + REFUND_REVIEW_DAYS * DAY);
      const mine = async (at: Date) =>
        (await applyQueueRules(app, at)).decided.filter((d) => d.id === id);

      expect(await mine(new Date(deadline.getTime() - 1))).toEqual([]);
      expect(await mine(deadline)).toEqual([{ id, kind: 'review_refund', decision: 'approve' }]);
      expect(await getQueueItem(app, id)).toMatchObject({
        outcome: { by: 'rule', founderEmail: null, decision: 'approve', at: deadline },
        reason: `No founder decided by ${deadline.toISOString()}`,
      });
      expect(await audits(id)).toEqual([
        {
          actor: 'system:founder_queue',
          action: 'founder_queue.default',
          before: { status: 'open' },
          after: {
            status: 'defaulted',
            kind: 'review_refund',
            subject,
            decision: 'approve',
            refunded_cents: 2699,
          },
          reason: `No founder decided by ${deadline.toISOString()}`,
        },
      ]);
      expect(await mine(new Date(deadline.getTime() + DAY))).toEqual([]);
      expect(await audits(id)).toHaveLength(1);
      // A founder who comes too late hears what the rule did.
      expect(
        await refusal(
          decideQueueItem(app, id, { founderId: ada, decision: 'decline', reason: 'Played it' }),
        ),
      ).toMatchObject({ code: 'already_decided', outcome: { by: 'rule', decision: 'approve' } });
    });

    it('never decides for a buyer who had a refund, or an order with a fraud flag', async () => {
      for (const evidence of [{ earlier_refunds: 1 }, { flagged: true }]) {
        const { id } = await open('review_refund', { subject: fresh('review_refund'), evidence });
        expect((await getQueueItem(app, id))?.rule).toBeNull();
      }
    });

    it('withdraws itself when either has happened since, and waits for a founder', async () => {
      const flagged = await refundRequest('rule_flagged');
      const refunded = await refundRequest('rule_refunded');
      const released = await refundRequest('rule_released');
      const opened = [];
      for (const request of [flagged, refunded, released]) {
        opened.push(await open('review_refund', { subject: request.subject }));
      }
      await open('fraud_flag', { subject: `order:${flagged.orderId}` });
      // Another refund to the same buyer, for another game.
      const other = await seedPaidOrder(db.sql, 'rule_other');
      await db.sql`
        UPDATE orders SET game_id = (SELECT id FROM games WHERE slug = 'cozy'),
          buyer_user_id = (SELECT buyer_user_id FROM orders WHERE id = ${refunded.orderId})
        WHERE id = ${other.orderId}
      `;
      await db.sql`
        INSERT INTO refunds (order_id, amount_cents, path, status)
        VALUES (${other.orderId}, 2699, 'self_serve', 'succeeded')
      `;
      // A flag a founder found nothing in does not hold the refund up.
      const flag = await open('fraud_flag', { subject: `order:${released.orderId}` });
      await decideQueueItem(app, flag.id, { founderId: ada, decision: 'release', now: now() });

      const at = later(REFUND_REVIEW_DAYS * DAY);
      const run = await applyQueueRules(app, at);
      const [a, b, c] = opened.map((o) => o.id);
      expect(run.failures).toEqual([]);
      // By ID: two that were opened in the same millisecond are decided in either order.
      const decided = new Map(run.decided.map((d) => [d.id, d]));
      expect([a, b, c].map((id) => decided.get(id ?? ''))).toEqual([
        { id: a, kind: 'review_refund', decision: null },
        { id: b, kind: 'review_refund', decision: null },
        { id: c, kind: 'review_refund', decision: 'approve' },
      ]);
      expect(await getQueueItem(app, a ?? '')).toMatchObject({
        rule: null,
        outcome: null,
        withdrawn: 'the order carries a fraud flag',
      });
      expect(await getQueueItem(app, b ?? '')).toMatchObject({
        rule: null,
        withdrawn: 'the buyer has had another refund',
      });
      // It stays a founder's to decide, whenever they come.
      await applyQueueRules(app, later(DAY));
      expect(
        await decideQueueItem(app, a ?? '', {
          founderId: ada,
          decision: 'approve',
          now: now(),
        }),
      ).toMatchObject({ by: 'founder', decision: 'approve' });
      expect((await audits(a ?? '')).map((row) => row.action)).toEqual([
        'founder_queue.withdraw_default',
        'founder_queue.decide',
      ]);
    });

    it('or a founder does: when both try at once, one wins', async () => {
      for (let round = 0; round < 8; round += 1) {
        const { subject } = await refundRequest(`race_${round}`);
        const { id } = await open('review_refund', { subject });
        const at = later(REFUND_REVIEW_DAYS * DAY);
        const founder = () =>
          refusal(
            decideQueueItem(app, id, {
              founderId: ada,
              decision: 'decline',
              reason: 'Over the limit',
              now: at,
            }),
          );
        const rule = () => applyQueueRules(app, at).then((run) => run.decided.map((d) => d.id));
        // Either may start first.
        const [refused, ruled] =
          round % 2 === 0
            ? await Promise.all([founder(), rule()])
            : await Promise.all([rule(), founder()]).then(([r, f]) => [f, r] as const);
        const item = await getQueueItem(app, id);
        const rows = await audits(id);
        expect(rows).toHaveLength(1);
        if (refused) {
          expect(refused).toMatchObject({ code: 'already_decided', outcome: { by: 'rule' } });
          expect(ruled).toContain(id);
          expect(item?.outcome).toMatchObject({ by: 'rule', decision: 'approve' });
        } else {
          expect(ruled).not.toContain(id);
          expect(item?.outcome).toMatchObject({ by: 'founder', decision: 'decline' });
        }
      }
    });

    it('and a founder who comes while the rule is deciding waits, then hears its decision', async () => {
      let started = () => {};
      let finish = () => {};
      const deciding = new Promise<void>((resolve) => (started = resolve));
      const finished = new Promise<void>((resolve) => (finish = resolve));
      const { review_refund: refund } = QUEUE_KINDS;
      const approve = refund.decisions['approve'];
      if (!approve) throw new Error('no approve');
      const slow: QueueKinds = {
        ...QUEUE_KINDS,
        review_refund: {
          ...refund,
          decisions: {
            ...refund.decisions,
            approve: {
              ...approve,
              apply: async () => {
                started();
                await finished;
              },
            },
          },
        },
      };
      const { subject } = await refundRequest('rule_first');
      const { id } = await open('review_refund', { subject });
      const at = later(REFUND_REVIEW_DAYS * DAY);
      const run = applyQueueRules(app, at, { kinds: slow });
      await deciding;
      let answered = false;
      const founder = refusal(
        decideQueueItem(app, id, { founderId: ada, decision: 'decline', reason: 'x', now: at }),
      ).finally(() => (answered = true));
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(answered).toBe(false);
      finish();
      expect((await run).decided).toContainEqual({
        id,
        kind: 'review_refund',
        decision: 'approve',
      });
      expect(await founder).toMatchObject({
        code: 'already_decided',
        outcome: { by: 'rule', decision: 'approve' },
      });
      expect(await audits(id)).toHaveLength(1);
    });

    it('leaves an item a founder is deciding at that moment to them', async () => {
      const { subject } = await refundRequest('held_lock');
      const { id } = await open('review_refund', { subject });
      const at = later(REFUND_REVIEW_DAYS * DAY);
      await app.begin(async (tx) => {
        await tx`SELECT 1 FROM founder_queue_items WHERE id = ${id} FOR UPDATE`;
        // It neither waits for the founder nor decides over them.
        expect((await applyQueueRules(app, at)).decided.map((d) => d.id)).not.toContain(id);
      });
      expect((await applyQueueRules(app, at)).decided.map((d) => d.id)).toContain(id);
    });
  });

  describe('the database holds the line', () => {
    it('refuses a decision without its audit row, or over another', async () => {
      const { id } = await open('invariant', { subject: fresh('invariant') });
      const at = later(1000);
      await expect(
        app`UPDATE founder_queue_items SET status = 'resolved', resolution = 'resolve',
              resolved_by = ${ada}, resolved_at = ${at} WHERE id = ${id}`,
      ).rejects.toThrow(/changed without an audit row/);
      // An audit row in another founder's name does not count.
      await expect(
        withAudit(
          app,
          {
            actor: `founder:${bo}`,
            action: 'founder_queue.decide',
            entity: `founder_queue_item:${id}`,
            now: at,
          },
          async (tx) => {
            await tx`UPDATE founder_queue_items SET status = 'resolved', resolution = 'resolve',
                       resolved_by = ${ada}, resolved_at = ${at} WHERE id = ${id}`;
            return { before: null, after: null, result: null };
          },
        ),
      ).rejects.toThrow(/changed without an audit row/);
      await decideQueueItem(app, id, {
        founderId: ada,
        decision: 'resolve',
        reason: 'Fixed the job',
        now: at,
      });
      await expect(
        app`UPDATE founder_queue_items SET resolution = 'other' WHERE id = ${id}`,
      ).rejects.toThrow(/a decided queue item is final/);
      await expect(
        app`UPDATE founder_queue_items SET status = 'open', resolution = NULL, resolved_by = NULL,
              resolved_at = NULL WHERE id = ${id}`,
      ).rejects.toThrow(/a decided queue item is final/);
    });

    it('refuses a rule’s decision early, different or absent, and a changed deadline', async () => {
      const { id } = await open('review_refund', { subject: fresh('review_refund') });
      const none = await open('support', { subject: fresh('support') });
      const deadline = new Date(clockMs + REFUND_REVIEW_DAYS * DAY);
      const byRule = (item: string, at: Date, resolution: string) =>
        app`UPDATE founder_queue_items SET status = 'defaulted', resolution = ${resolution},
              resolved_at = ${at} WHERE id = ${item}`;
      for (const attempt of [
        byRule(id, new Date(deadline.getTime() - 1), 'approve'),
        byRule(id, deadline, 'decline'),
        byRule(none.id, deadline, 'close'),
      ]) {
        await expect(attempt).rejects.toThrow(/defaults only to its own rule, at its deadline/);
      }
      await expect(
        app`UPDATE founder_queue_items SET default_at = ${now()} WHERE id = ${id}`,
      ).rejects.toThrow(/keeps its default, or has it withdrawn/);
      await expect(
        app`UPDATE founder_queue_items SET default_action = 'close', default_at = ${now()}
            WHERE id = ${none.id}`,
      ).rejects.toThrow(/keeps its default, or has it withdrawn/);
      await expect(
        app`UPDATE founder_queue_items SET default_action = NULL, default_at = NULL WHERE id = ${id}`,
      ).rejects.toThrow(/changed without an audit row/);
    });

    it('lets what was found by comparing the books close by itself, audited, and nothing else', async () => {
      const { id } = await open('invariant', { subject: fresh('invariant') });
      const other = await open('support', { subject: fresh('support') });
      const close = (item: string, resolution = 'cleared') =>
        app`UPDATE founder_queue_items SET status = 'cleared', resolution = ${resolution},
              resolved_at = ${now()} WHERE id = ${item}`;
      await expect(close(id)).rejects.toThrow(/changed without an audit row/);
      await expect(close(id, 'resolve')).rejects.toThrow(/only what was found by comparing/);
      await expect(close(other.id)).rejects.toThrow(/only what was found by comparing/);
      const by = { actor: 'system:ledger-checks', reason: 'Right again', now: now() };
      expect(await clearQueueItem(app, id, by)).toBe(true);
      expect((await getQueueItem(app, id))?.outcome).toEqual({
        ...{ by: 'itself', founderEmail: null, decision: 'cleared', choice: null, at: now() },
      });
      expect(await audits(id)).toMatchObject([
        {
          ...{ action: 'founder_queue.clear', actor: 'system:ledger-checks' },
          ...{ reason: 'Right again', before: { status: 'open' } },
        },
      ]);
      // It is over like any other: nobody decides it, or closes it, once more.
      expect(await clearQueueItem(app, id, by)).toBe(false);
      const late = { founderId: ada, decision: 'resolve', reason: 'x', now: now() };
      expect(await refusal(decideQueueItem(app, id, late))).toMatchObject({
        ...{ code: 'already_decided', outcome: { by: 'itself' } },
      });
      expect((await decidedQueueItems(app, { limit: 1 })).map((item) => item.id)).toEqual([id]);
    });

    it('lets the application open and decide items, and nothing else', async () => {
      const refused = [
        app`INSERT INTO founder_queue_items (kind, subject, status, resolution, resolved_at)
            VALUES ('alert', 'alert:x', 'defaulted', 'resolve', now())`,
        app`UPDATE founder_queue_items SET evidence = '{}'`,
        app`UPDATE founder_queue_items SET subject = 'alert:y'`,
        app`UPDATE founder_queue_items SET urgent = true`,
        app`UPDATE founder_queue_items SET created_at = now()`,
        app`DELETE FROM founder_queue_items`,
        app`UPDATE founder_digests SET outcome = 'sent'`,
        app`DELETE FROM founder_digests`,
      ];
      for (const attempt of refused) await expect(attempt).rejects.toThrow(/permission denied/);
      await expect(
        asApp(
          db.sql,
          (tx) => tx`INSERT INTO founder_digests (week, founder_id, outcome, recorded_at)
                     VALUES ('2027-03-02', ${ada}, 'sent', now())`,
        ),
      ).rejects.toThrow(/founder_digests_week_check/);
    });
  });

  describe('the weekly digest (P36 part 3)', () => {
    it('belongs to the latest Monday 07:00 UTC', () => {
      const cases: [string, string][] = [
        ['2027-03-01T06:59:59Z', '2027-02-22'],
        ['2027-03-01T07:00:00Z', '2027-03-01'],
        ['2027-03-03T12:00:00Z', '2027-03-01'],
        ['2027-03-07T23:59:59Z', '2027-03-01'],
        // A year boundary: Friday 1 January 2027 belongs to Monday 28 December 2026.
        ['2027-01-01T00:00:00Z', '2026-12-28'],
      ];
      for (const [at, week] of cases) {
        expect([at, digestWeek(new Date(at)).week]).toEqual([at, week]);
      }
      expect(digestWeek(new Date('2027-03-04T00:00:00Z')).at).toEqual(
        new Date('2027-03-01T07:00:00Z'),
      );
    });

    it('counts what waits, what the rules decide next and what they decided', async () => {
      // Everything opened so far is decided, so the counts are this test's own. Most refund requests
      // in this file are made up, and there is no money behind them to give back.
      const { review_refund: refund } = QUEUE_KINDS;
      const { approve } = refund.decisions;
      if (!approve) throw new Error('a refund can be approved');
      const onPaper = { ...refund, decisions: { approve: { ...approve, apply: undefined } } };
      const kinds: QueueKinds = { ...QUEUE_KINDS, review_refund: onPaper };
      for (const item of (await openQueueItems(app, { limit: 1000 })).items) {
        const offered = Object.entries(QUEUE_KINDS[item.kind].decisions).filter(
          ([, { letter, elsewhere }]) => !letter && !elsewhere,
        );
        // One that only closes the item, where there is one: not every subject here is real.
        const [name = '', decision] = offered.find(([, { apply }]) => !apply) ?? offered[0] ?? [];
        const clear = {
          founderId: ada,
          decision: name,
          choice: decision?.choice?.options[0]?.value ?? null,
          reason: 'Clearing up',
          now: now(),
        };
        await decideQueueItem(app, item.id, clear, kinds);
      }
      const since = later(1000);
      const empty = await queueDigest(app, since);
      expect(empty).toEqual({ open: 0, kinds: [], next: [], decided: [] });

      const approved = await refundRequest('digest_a');
      await open('review_refund', { subject: approved.subject });
      const at = later(REFUND_REVIEW_DAYS * DAY);
      await applyQueueRules(app, at);
      const waiting = await refundRequest('digest_b');
      await open('review_refund', { subject: waiting.subject });
      await open('support', { subject: fresh('support') });
      await open('support', { subject: fresh('support') });

      expect(await queueDigest(app, since)).toEqual({
        open: 3,
        kinds: [
          { label: 'Support', count: 2 },
          { label: 'Refund review', count: 1 },
        ],
        next: [
          {
            label: 'Refund review',
            decision: 'Approve refund',
            count: 1,
            at: new Date(clockMs + REFUND_REVIEW_DAYS * DAY),
          },
        ],
        decided: [{ label: 'Refund review', done: 'Refund approved', count: 1 }],
      });
      // What the rule decided before the last digest was in that one.
      expect((await queueDigest(app, at)).decided).toEqual([]);
    });

    it('goes once to each live founder who was one when it was due', async () => {
      const digest = { week: '2030-01-07', at: new Date('2030-01-07T07:00:00Z') };
      const due = async () => (await foundersAwaitingDigest(app, digest)).map((f) => f.email);
      expect(await due()).toEqual(['ada@example.test', 'bo@example.test']);
      await recordFounderDigest(app, {
        week: digest.week,
        founderId: ada,
        outcome: 'sent',
        now: digest.at,
      });
      await recordFounderDigest(app, {
        week: digest.week,
        founderId: ada,
        outcome: 'unreachable',
        now: digest.at,
      });
      expect(await due()).toEqual(['bo@example.test']);
      // A founder invited after the digest was due waits for the next one.
      await db.sql`UPDATE founders SET added_at = '2030-01-08T00:00:00Z' WHERE user_id = ${bo}`;
      expect(await due()).toEqual([]);
      expect(
        (
          await foundersAwaitingDigest(app, {
            ...digest,
            week: '2030-01-14',
            at: new Date('2030-01-14T07:00:00Z'),
          })
        ).map((f) => f.email),
      ).toEqual(['ada@example.test', 'bo@example.test']);
    });
  });
});
