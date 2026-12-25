import { randomUUID } from 'node:crypto';

import { answerDisputes, unansweredDisputes, type DisputeDeps } from '@sp/db';
import { stripeClient } from '@sp/integrations/stripe';
import { beforeEach, describe, expect, it } from 'vitest';

import { disputeAnswersJob, openDisputesJob } from './dispute-answers';
import type { JobDefinition } from './jobs';
import { useShop, type ShopOrder } from './test-shop';

/** What we answer a bank, and what comes of it (plan 6.7, P36 part 2; Refund Policy 14.4). */
describe('answers to disputed payments', () => {
  const shop = useShop();
  const deps = (): DisputeDeps => ({ ...shop.deps, stripe: stripeClient(shop.standIn.settings) });
  const run = (job: JobDefinition<Record<string, never>>) =>
    job.handler(
      {},
      {
        ...shop.context,
        ...{ jobId: 'job', retryCount: 0, signal: new AbortController().signal },
      },
    );
  const answer = () => run(disputeAnswersJob({ ...deps(), alerter: shop.alerter }));

  const bought = async (wanted: Parameters<typeof shop.order>[0] = {}) => {
    const order = await shop.order(wanted);
    const charge = shop.standIn.pay(order.checkoutId);
    await shop.hearAll();
    await shop.post();
    return { order, charge };
  };
  /** Somebody activates the game that an order paid for and plays it, or only the one. */
  const plays = async ({ orderId, buyerUserId, gameId }: ShopOrder, minutes = 90) => {
    const install = randomUUID();
    await shop.sql`
      INSERT INTO devices (install_id, user_id, game_id, platform, entitlement_id, device_name,
        first_seen, last_seen)
      SELECT ${install}, ${buyerUserId}, ${gameId}, 'windows', id, 'ROBINS-PC', ${shop.now},
        ${shop.now}
      FROM entitlements WHERE order_id = ${orderId}
    `;
    if (minutes === 0) return;
    const from = Math.floor(shop.now.getTime() / 60_000);
    await shop.sql`
      INSERT INTO play_sessions (session_id, entitlement_id, install_id, version, platform,
        started_at, covered)
      SELECT ${randomUUID()}, id, ${install}, '1.0.0', 'windows', ${shop.now},
        ${`{[${from},${from + minutes})}`}::int4multirange
      FROM entitlements WHERE order_id = ${orderId}
    `;
  };
  const answers = async ({ orderId }: ShopOrder) =>
    (
      await shop.sql<
        { stage: string; answer: string; why: string; sent: boolean; refusal: string | null }[]
      >`
        SELECT a.stage, a.answer, a.why, a.sent_at IS NOT NULL AS sent, a.refusal
        FROM dispute_answers a JOIN disputes d ON d.id = a.dispute_id
        WHERE d.order_id = ${orderId} ORDER BY a.decided_at, a.stage DESC
      `
    ).map((row) => Object.values(row));
  const row = async ({ orderId }: ShopOrder) => {
    const [dispute] = await shop.sql`
      SELECT status, outcome, evidence_submitted_at AS "sentAt", fee_cents AS fee,
        counter_fee_cents AS counter FROM disputes WHERE order_id = ${orderId}
    `;
    return dispute;
  };
  const standing = async ({ orderId }: ShopOrder) => [
    String((await shop.row(orderId)).status),
    ...(await shop.licences(orderId)).map(({ status }) => status),
  ];
  /** How often evidence went to a bank, or a dispute was accepted. */
  const calls = (id: string) =>
    shop.standIn.calls.filter(({ call }) => call.startsWith('POST') && call.includes(id)).length;

  beforeEach(async () => {
    await shop.hearAll();
    // Whatever the test before this one left at a bank.
    for (const dispute of shop.standIn.disputes.values()) {
      if (dispute.status.endsWith('needs_response')) shop.standIn.winDispute(dispute.id);
    }
    await shop.hearAll();
    shop.alerts.length = 0;
  });

  it('come every ten minutes, and open disputes are asked about every night', () => {
    const { alerter } = shop;
    const jobs = [disputeAnswersJob, openDisputesJob].map((job) => job({ ...deps(), alerter }));
    expect(jobs.map(({ name, cron }) => [name, cron])).toEqual([
      ['dispute-answers', '4-59/10 * * * *'],
      ['open-disputes', '19 3 * * *'],
    ]);
  });

  it('the game was played: the bank gets our evidence at once, and no founder is asked', async () => {
    const { order, charge } = await bought({ code: undefined, ip: [] });
    shop.later(0, 1);
    await plays(order);
    shop.later(3);
    const dispute = shop.standIn.dispute(charge.id);
    await shop.hearAll();
    await answer();
    expect(dispute).toMatchObject({
      status: 'under_review',
      evidence_details: { submission_count: 1 },
    });
    const { access_activity_log: log, uncategorized_text: receipt } = dispute.evidence;
    expect(log).toMatch(/Activated on a computer with Windows/);
    expect(log).toMatch(/Played for 1 hour and 30 minutes in all\.$/);
    expect(receipt).toMatch(/^Our receipt, sent to the buyer by email on /);
    expect(receipt).toContain(`Order ${order.orderId}`);
    // Nothing in it says who the buyer is, nor what their computer is called.
    expect(JSON.stringify(dispute.evidence)).not.toMatch(/@|robins-pc/i);
    expect(await answers(order)).toEqual([['dispute', 'evidence', 'used', true, null]]);
    expect(await row(order)).toMatchObject({ status: 'under_review', sentAt: shop.now });
    expect(await standing(order)).toEqual(['disputed', 'suspended']);
    expect(await shop.queueItems()).toEqual([]);
    expect(shop.logged.at(-1)).toContain('"evidence":1,"accepted":0,"refused":0');

    // Once is enough, and what the bank decides is followed as before.
    await answer();
    expect(calls(dispute.id)).toBe(1);
    shop.standIn.winDispute(dispute.id);
    await shop.hearAll();
    expect(await standing(order)).toEqual(['paid', 'active']);
  });

  it('an activation alone is a record too', async () => {
    const { order, charge } = await bought();
    await plays(order, 0);
    const dispute = shop.standIn.dispute(charge.id);
    await shop.hearAll();
    await answer();
    expect(dispute.status).toBe('under_review');
    expect(dispute.evidence.access_activity_log).toMatch(/The game has not been played so far\.$/);
  });

  it('nobody ever activated it: the buyer keeps the money, and the licence ends', async () => {
    const { order, charge } = await bought();
    const dispute = shop.standIn.dispute(charge.id);
    await shop.hearAll();
    await answer();
    expect(dispute.status).toBe('lost');
    expect(await answers(order)).toEqual([['dispute', 'accept', 'unused', true, null]]);
    expect(await row(order)).toMatchObject({ status: 'lost', outcome: 'lost', sentAt: null });
    expect(await standing(order)).toEqual(['dispute_lost', 'revoked']);
    const [audit] = await shop.sql`
      SELECT a.actor, a.after FROM audit_log a JOIN disputes d ON a.entity = 'dispute:' || d.id
      WHERE d.order_id = ${order.orderId}
    `;
    expect(audit).toEqual({
      actor: 'system:dispute-answers',
      after: { stage: 'dispute', answer: 'accept', why: 'unused' },
    });
  });

  it('the money is with the buyer already: the bank reads so, also if the game was never used', async () => {
    const { order, charge } = await bought();
    shop.standIn.refund(charge.id);
    await shop.hearAll();
    const dispute = shop.standIn.dispute(charge.id);
    await shop.hearAll();
    await answer();
    expect(dispute.status).toBe('under_review');
    expect(dispute.evidence.uncategorized_text).toMatch(
      /^We have refunded this payment in full:\n/,
    );
    expect(await answers(order)).toEqual([['dispute', 'evidence', 'refunded', true, null]]);
  });

  it('we had decided to refund it, and the bank was faster: the buyer gets it this way', async () => {
    const { order, charge } = await bought();
    await plays(order);
    const dispute = shop.standIn.dispute(charge.id);
    await shop.app`
      INSERT INTO refunds (order_id, amount_cents, path, reason, status)
      VALUES (${order.orderId}, ${charge.amount}, 'review', 'not_working', 'pending')
    `;
    await shop.hearAll();
    expect(await shop.refunds(order.orderId)).toMatchObject([{ status: 'canceled' }]);
    await answer();
    expect(dispute.status).toBe('lost');
    expect(await answers(order)).toEqual([['dispute', 'accept', 'owed', true, null]]);
  });

  it('a second payment for one game is the buyer’s, whatever they played', async () => {
    const { order } = await bought();
    await plays(order);
    // The page of an earlier try was still open somewhere.
    const page = await shop.page(order, 2);
    const second = shop.standIn.pay(page);
    const dispute = shop.standIn.dispute(second.id);
    await shop.hearAll();
    await answer();
    expect(dispute.status).toBe('lost');
    expect(await answers(order)).toEqual([['dispute', 'accept', 'owed', true, null]]);
    expect(await standing(order)).toEqual(['paid', 'active']);
  });

  describe('a bank that only asks', () => {
    it('reads what we know, and again once it takes the money', async () => {
      const { order, charge } = await bought();
      const dispute = shop.standIn.dispute(charge.id, { inquiry: true });
      await shop.hearAll();
      await answer();
      expect(dispute.status).toBe('warning_under_review');
      expect(await standing(order)).toEqual(['paid', 'active']);
      await plays(order);
      shop.later(5);
      shop.standIn.withdraw(dispute.id);
      await shop.hearAll();
      await answer();
      expect(dispute).toMatchObject({
        status: 'under_review',
        evidence_details: { submission_count: 2 },
      });
      expect(dispute.evidence.access_activity_log).toContain('Activated on');
      expect(await answers(order)).toEqual([
        ['inquiry', 'evidence', 'asked', true, null],
        ['dispute', 'evidence', 'used', true, null],
      ]);
    });
  });

  it('what Stripe takes for the answer is a cost of ours, and shows apart', async () => {
    const { order, charge } = await bought();
    await plays(order);
    shop.standIn.counterFeeCents = 1500;
    shop.standIn.dispute(charge.id, { feeCents: 2000 });
    await shop.hearAll();
    await answer();
    shop.standIn.counterFeeCents = 0;
    expect(await row(order)).toMatchObject({ fee: '3500', counter: '1500' });
    const fees = (await shop.ledger(order.orderId)).filter(([, line]) => line === 'dispute_fee');
    expect(fees).toEqual([
      ['dispute_withdrawn', 'dispute_fee', 'company_cost', -2000],
      ['cost', 'dispute_fee', 'company_cost', -1500],
    ]);
  });

  describe('goes once', () => {
    it('when we die right after Stripe had it', async () => {
      const { stripe, ...rest } = deps();
      const dies = async (sent: Promise<unknown>): Promise<never> => {
        await sent;
        throw new Error('the power went out');
      };
      const dying: DisputeDeps = {
        ...rest,
        stripe: {
          ...stripe,
          answerDispute: (sent) => dies(stripe.answerDispute(sent)),
          acceptDispute: (id) => dies(stripe.acceptDispute(id)),
        },
      };
      for (const played of [true, false]) {
        const { order, charge } = await bought();
        if (played) await plays(order);
        const dispute = shop.standIn.dispute(charge.id);
        await shop.hearAll();
        expect((await answerDisputes(dying, 'request')).failed).toHaveLength(1);
        expect((await answers(order))[0]?.[3]).toBe(false);
        await answer();
        expect((await answers(order))[0]?.[3]).toBe(true);
        expect(dispute.status).toBe(played ? 'under_review' : 'lost');
        expect(dispute.evidence_details.submission_count).toBe(played ? 1 : 0);
      }
    });

    it('when two do it at the same moment, and it says the same', async () => {
      const { order, charge } = await bought();
      await plays(order);
      const dispute = shop.standIn.dispute(charge.id);
      await shop.hearAll();
      const runs = await Promise.all([1, 2, 3].map(() => answerDisputes(deps(), 'request')));
      expect(runs.flatMap(({ failed }) => failed)).toEqual([]);
      expect(dispute.evidence_details.submission_count).toBe(1);
      expect(await answers(order)).toHaveLength(1);
    });

    it('and not at all when a founder has answered at Stripe', async () => {
      const { order, charge } = await bought();
      await plays(order);
      const dispute = shop.standIn.dispute(charge.id);
      await shop.hearAll();
      dispute.status = 'under_review';
      await answer();
      expect(calls(dispute.id)).toBe(0);
      expect(await answers(order)).toEqual([]);
      expect(await row(order)).toMatchObject({ status: 'under_review' });
    });
  });

  describe('a founder hears of it', () => {
    it('when Stripe is down for longer: the job fails, and the next one sends it', async () => {
      const { order, charge } = await bought();
      const dispute = shop.standIn.dispute(charge.id);
      await shop.hearAll();
      shop.standIn.fail(503, /POST .*disputes/, { retry: false });
      await expect(answer()).rejects.toThrow('1 disputes were not answered');
      expect(shop.logged.at(-1)).toContain('"disputeId"');
      shop.standIn.recover();
      await answer();
      expect(dispute.status).toBe('lost');
      expect(await answers(order)).toHaveLength(1);
    });

    it('when Stripe does not take it, and it is not sent again', async () => {
      const { order, charge } = await bought();
      await plays(order);
      const dispute = shop.standIn.dispute(charge.id);
      await shop.hearAll();
      shop.standIn.fail(400, /POST .*disputes/, { retry: false });
      await answer();
      expect(await answers(order)).toEqual([['dispute', 'evidence', 'used', false, 'refused']]);
      expect(shop.alerts).toMatchObject([{ key: 'disputes_unanswered', detail: { disputes: 1 } }]);
      shop.standIn.recover();
      await answer();
      expect(calls(dispute.id)).toBe(1);
      expect(shop.alerts).toHaveLength(1);
      expect(shop.logged.join('\n')).not.toContain(order.email);

      // They answer it at Stripe, and that is the end of it: the next one is news again.
      dispute.status = 'under_review';
      await run(openDisputesJob({ ...deps(), alerter: shop.alerter }));
      await answer();
      const { charge: another } = await bought();
      shop.standIn.dispute(another.id);
      await shop.hearAll();
      shop.standIn.fail(400, /POST .*disputes/, { retry: false });
      await answer();
      shop.standIn.recover();
      expect(shop.alerts).toHaveLength(2);
    });

    it('when nothing went for a day, or the bank asks a second time', async () => {
      const { charge } = await bought();
      const dispute = shop.standIn.dispute(charge.id);
      await shop.hearAll();
      const waits = async () => (await unansweredDisputes(shop.app, shop.now))?.disputes ?? 0;
      expect(await waits()).toBe(0);
      shop.later(1, 1);
      expect(await waits()).toBe(1);
      await answer();
      expect(await waits()).toBe(0);
      expect(shop.alerts).toEqual([]);

      dispute.status = 'appeal_needs_response' as typeof dispute.status;
      await run(openDisputesJob({ ...deps(), alerter: shop.alerter }));
      // Lost for us, so nobody looks again by themselves; the next word about it is Stripe's.
      expect(await waits()).toBe(0);
    });
  });

  it('nothing is said after the last day, or to a bank that takes no answer', async () => {
    const { order, charge } = await bought();
    await plays(order);
    const dispute = shop.standIn.dispute(charge.id);
    await shop.hearAll();
    shop.later(8);
    await answer();
    expect(calls(dispute.id)).toBe(0);
    const { order: another, charge: other } = await bought();
    const silent = shop.standIn.dispute(other.id);
    silent.evidence_details.due_by = 0;
    await shop.hearAll();
    await answer();
    expect(calls(silent.id)).toBe(0);
    expect([...(await answers(order)), ...(await answers(another))]).toEqual([]);
    // Of the second one no founder hears either: there is nothing that they could do.
    shop.later(2);
    expect((await unansweredDisputes(shop.app, shop.now))?.disputes).toBe(1);
  });

  it('asks every night about what is not decided, in case we never heard', async () => {
    const { order, charge } = await bought();
    await plays(order);
    const dispute = shop.standIn.dispute(charge.id);
    await shop.hearAll();
    await answer();
    shop.standIn.winDispute(dispute.id);
    shop.news();
    expect(await standing(order)).toEqual(['disputed', 'suspended']);
    await run(openDisputesJob({ ...deps(), alerter: shop.alerter }));
    expect(await standing(order)).toEqual(['paid', 'active']);
  });
});
