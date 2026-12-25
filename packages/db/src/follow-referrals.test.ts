import type { NoticeText } from '@sp/domain';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { balances } from './balances';
import { voidReferral } from './corrections';
import type { SeededOrder, SeededStreamer } from './fixtures';
import { followReferrals, type FollowedReferrals } from './follow-referrals';
import {
  decideQueueItem,
  getQueueItem,
  liveEvidence,
  openQueueItems,
  type QueueItem,
} from './founder-queue';
import { markMessageSending } from './messages';
import { creatorNotices } from './notices';
import { QUEUE_KINDS } from './queue-kinds';
import { lateIdentityChecks } from './referral-cases';
import { checkReferrals } from './referral-checks';
import { atOnce, payOut, someoneWaits } from './test-helpers';
import { useSales } from './test-sales';

const DAY = 86_400_000;
const notice = (subject: string): NoticeText => ({ kind: 'hold', subject, body: `${subject}.` });

/** What founders decide about an invitation, and what comes of it (plan 12.3, P33; Terms 36.24). */
describe('a case about an inviter and the streamer they invited', () => {
  const sales = useSales();
  let ada = '';
  let leo: SeededStreamer;
  let maya: SeededStreamer;
  let sale: SeededOrder;
  let made = 0;

  beforeAll(async () => {
    const [founder] = await sales.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES ('ada@group.test', 'ada@group.test')
      RETURNING id
    `;
    ada = founder?.id ?? '';
    await sales.sql`INSERT INTO founders (user_id) VALUES (${ada})`;
  });

  /** Both open their dashboards on one device, or are paid to one bank account. */
  const share = async (what: 'device' | 'bank account', people = [leo, maya]) => {
    const hash = (made += 1).toString(16).padStart(64, '0');
    for (const { userId, creatorId } of people) {
      if (what === 'device') {
        await sales.sql`
          INSERT INTO account_sightings (user_id, kind, value_hash, seen_at)
          VALUES (${userId}, 'device', ${hash}, ${sales.now})
        `;
      } else {
        await sales.sql`
          INSERT INTO payout_profiles (creator_id, version, bank_details_encrypted, key_version,
            account_hmac, hmac_key_version, payout_name, country, created_at)
          SELECT ${creatorId}, coalesce(max(version), 0) + 1, ${Buffer.alloc(48, 5)}, 1, ${hash}, 1,
            ${`Payee ${creatorId}`}, 'SE', ${sales.now}
          FROM payout_profiles WHERE creator_id = ${creatorId}
        `;
      }
    }
    expect((await checkReferrals(sales.app, sales.now)).failed).toEqual([]);
  };
  const itemOf = async (recruit = maya): Promise<QueueItem | undefined> =>
    (await openQueueItems(sales.app, { limit: 500 })).items.find(
      ({ subject }) => subject === `referral:${recruit.creatorId}`,
    );
  const decide = async (decision: 'release' | 'ask' | 'void', recruit = maya) =>
    decideQueueItem(sales.app, (await itemOf(recruit))?.id ?? '', {
      ...{ founderId: ada, decision, reason: 'We looked at both', now: sales.now },
    });
  const refused = (act: Promise<unknown>, message: RegExp) =>
    expect(act).rejects.toMatchObject({
      name: 'DecisionRefused',
      message: expect.stringMatching(message),
    });

  const queue = { send: async () => 'job' };
  /** The hourly job: how many it asked, told and moved. */
  const follow = async (): Promise<FollowedReferrals> =>
    followReferrals(sales.app, {
      ...{ queue, requestId: 'req_follow', now: sales.now },
      words: {
        ask: ({ matches, until }) =>
          notice(`Asked about ${matches.join(', ')} until ${until.toISOString().slice(0, 10)}`),
        released: ({ matches }) => notice(`Released after ${matches.join(', ')}`),
        voided: ({ match }) => notice(`Voided for ${match}`),
      },
    });
  const nothing = { asked: 0, told: 0, moved: 0, failed: [] };
  /** Our emails to an inviter go out now. */
  const mailGoes = async (to = leo) => {
    const waiting = await sales.sql<{ id: string }[]>`
      SELECT id FROM messages WHERE creator_id = ${to.creatorId} AND sent_at IS NULL ORDER BY id
    `;
    for (const { id } of waiting)
      await sales.app.begin((tx) => markMessageSending(tx, id, sales.now));
  };
  /** What an inviter has read from us, oldest first. */
  const told = async (who = leo) =>
    (await creatorNotices(sales.app, who.creatorId, sales.now))
      .map(({ subject }) => subject)
      .reverse();
  const held = async () => (await balances(sales.app, leo.creatorId, sales.now)).heldCents;
  /** The two rows of what a founder reads now that are about time and money. */
  const now = async () => {
    const item = await itemOf();
    if (!item) return null;
    const [section] = await liveEvidence({ sql: sales.app, sealing: {} as never }, item);
    return Object.fromEntries((section?.rows ?? []).map(({ label, value }) => [label, value]));
  };

  beforeEach(async () => {
    // Whatever the test before this one left.
    await follow();
    leo = await sales.streamer();
    maya = await sales.streamer(leo);
    sale = await sales.sale({ code: maya.code });
    sales.later(14);
  });

  it('AT-24 a void moves what was held to the platform, and new sales pay no share', async () => {
    await share('bank account');
    expect(await held()).toBe(127n);
    expect((await itemOf())?.urgent).toBe(true);
    await decide('ask');
    expect(await follow()).toEqual({ ...nothing, asked: 1 });
    // While it waits for the inviter, it is nothing to be alarmed about.
    expect((await itemOf())?.urgent).toBe(false);
    await mailGoes();
    sales.later(14);
    await decide('void');
    expect(await follow()).toEqual({ ...nothing, told: 1, moved: 1 });
    expect(await told()).toEqual([
      `Asked about bank_account until ${sales.now.toISOString().slice(0, 10)}`,
      'Voided for bank_account',
    ]);
    expect((await sales.groups(sale)).at(-1)).toEqual({
      ...{ key: `void:${sale.orderId}`, kind: 'void' },
      lines: [
        ['void_transfer', leo.creatorId, -127],
        ['void_transfer', 'platform', 127],
      ],
    });
    expect(await sales.sums(sale)).toMatchObject({ [leo.creatorId]: 0, platform: 127 });
    expect(await held()).toBe(0n);

    const next = await sales.sale({ code: maya.code });
    expect(await sales.sums(next)).toMatchObject({ platform: 127, [maya.creatorId]: 762 });
    expect(Object.keys(await sales.sums(next))).not.toContain(leo.creatorId);
    // The founder's word, the audit log's, and nothing left to do or to decide.
    const [audit] = await sales.sql`
      SELECT actor, reason FROM audit_log
      WHERE action = 'referral.void' AND entity = ${`referral:${maya.creatorId}`}
    `;
    expect(audit).toMatchObject({
      actor: `founder:${ada}`,
      reason: /^One person, as founder_queue_/,
    });
    expect(await itemOf()).toBeUndefined();
    expect(await follow()).toEqual(nothing);
    expect((await checkReferrals(sales.app, sales.now)).failed).toEqual([]);
    expect(await itemOf()).toBeUndefined();
  });

  describe('before a void, the inviter has 14 days to explain (36.24)', () => {
    it('from the day our email reaches them', async () => {
      await share('device');
      await refused(decide('void'), /^Ask the inviter about it first\. They have 14 days/);
      await decide('ask');
      expect(await itemOf()).toBeUndefined();
      await follow();
      // The case is back, and says that it waits for the inviter.
      const item = await itemOf();
      expect(QUEUE_KINDS.identity_check.title(item?.evidence)).toBe('Same device, inviter asked');
      sales.later(20);
      await refused(decide('void'), /has not reached the inviter yet/);
      expect(await now()).toMatchObject({ 'Can explain until': { text: /not reached them yet/ } });
      await mailGoes();
      const until = sales.now.getTime() + 14 * DAY;
      sales.later(13);
      await refused(
        decide('void'),
        new RegExp(`^The inviter has until ${new Date(until).toISOString().slice(0, 10)} `),
      );
      expect(await now()).toMatchObject({
        'The same': { text: 'device' },
        'Not paid out': { cents: 127 },
        'Can explain until': { at: new Date(until).toISOString() },
      });
      sales.later(1);
      await decide('void');
      expect(await follow()).toMatchObject({ told: 1, moved: 1 });
    });

    it('and once more when something else is found since', async () => {
      await share('device');
      await decide('ask');
      await follow();
      await mailGoes();
      sales.later(10);
      await share('bank account');
      sales.later(4);
      await refused(decide('void'), /^Ask the inviter about it first/);
      expect(await now()).not.toHaveProperty('Asked');
      await decide('ask');
      await follow();
      expect((await told()).at(-1)).toMatch(/^Asked about bank_account, device until /);
      await mailGoes();
      sales.later(14);
      await decide('void');
      await follow();
      expect((await told()).at(-1)).toBe('Voided for bank_account');
    });

    it('and they are asked once', async () => {
      await share('device');
      await decide('ask');
      const runs = await atOnce(
        sales.sql,
        (tx) => tx`SELECT FROM creators WHERE id = ${leo.creatorId} FOR UPDATE`,
        [follow, follow],
      );
      expect(runs.map(({ asked }) => asked).sort()).toEqual([0, 1]);
      expect(runs.flatMap(({ failed }) => failed)).toEqual([]);
      await refused(
        decide('ask'),
        /^We asked them already, and our email has not reached them yet/,
      );
      await mailGoes();
      await refused(decide('ask'), /^We asked them already, and they have until /);
      expect(await told()).toHaveLength(1);
    });
  });

  describe('released: they are two people', () => {
    it('the share is not held any more, and the same match never holds one again (36.21)', async () => {
      await share('device');
      await decide('release');
      expect(await held()).toBe(0n);
      await share('device');
      expect(await itemOf()).toBeUndefined();
      expect(await held()).toBe(0n);
      // Nobody had told the inviter that anything was wrong.
      expect(await follow()).toEqual(nothing);
      expect(await told()).toEqual([]);
      const [row] = await sales.sql<{ after: object }[]>`
        SELECT after FROM audit_log WHERE action = 'founder_queue.decide'
          AND after->>'subject' = ${`referral:${maya.creatorId}`}
      `;
      expect(row?.after).toMatchObject({ decision: 'release', matches: ['device'] });
    });

    it('nobody is asked any more, when that comes before the question went out', async () => {
      await share('device');
      await decide('ask');
      // Something else is found within the hour, and with it the case is back.
      await share('bank account');
      await decide('release');
      expect(await follow()).toEqual(nothing);
      expect(await told()).toEqual([]);
      expect(await held()).toBe(0n);
    });

    it('the inviter hears of it, once, if we had asked them', async () => {
      await share('device');
      await decide('ask');
      await follow();
      await mailGoes();
      sales.later(10);
      await share('bank account');
      await decide('ask');
      await follow();
      await decide('release');
      expect(await follow()).toEqual({ ...nothing, told: 1 });
      expect((await told()).at(-1)).toBe('Released after bank_account, device');
      expect(await follow()).toEqual(nothing);
      expect(await held()).toBe(0n);
    });
  });

  it('the shares of every sale go to the platform, but not one that was paid (36.26)', async () => {
    const [first] = await sales.sql<{ id: string }[]>`
      SELECT id FROM ledger_entries WHERE order_id = ${sale.orderId} AND line = 'referral'
    `;
    const [draft, open] = [
      await sales.sale({ code: maya.code }),
      await sales.sale({ code: maya.code }),
    ];
    const refunded = await sales.sale({ code: maya.code });
    await sales.refundAll(refunded);
    const [second] = await sales.sql<{ id: string }[]>`
      SELECT id FROM ledger_entries WHERE order_id = ${draft.orderId} AND line = 'referral'
    `;
    await payOut(sales.sql, leo.creatorId, [first?.id ?? '']);
    await payOut(sales.sql, leo.creatorId, [second?.id ?? ''], { to: 'approved' });
    await share('device');
    await decide('ask');
    await follow();
    await mailGoes();
    sales.later(14);
    await decide('void');
    const runs = await atOnce(
      sales.sql,
      (tx) => tx`SELECT FROM orders WHERE id IN ${tx([draft.orderId, open.orderId])} FOR UPDATE`,
      [follow, follow],
    );
    expect(runs.map(({ moved }) => moved).reduce((sum, one) => sum + one)).toBe(2);
    expect(runs.flatMap(({ failed }) => failed)).toEqual([]);
    for (const [order, cents] of [
      [sale, 127],
      [draft, 0],
      [open, 0],
    ] as const) {
      expect((await sales.sums(order))[leo.creatorId]).toBe(cents);
    }
    expect((await sales.groups(refunded)).map(({ kind }) => kind)).toEqual(['sale', 'refund']);
  });

  describe('voided on the streamer’s page instead (M1b.38b)', () => {
    const voidThere = () =>
      voidReferral(sales.app, queue, {
        ...{ creatorId: maya.creatorId, from: leo.creatorId, founderId: ada },
        ...{ reason: 'They told us', notice: notice('Voided there') },
        ...{ requestId: 'req_page', now: sales.now },
      });

    it('decides the case in the queue with it, and the inviter reads of it once', async () => {
      await share('device');
      const item = await itemOf();
      await voidThere();
      expect(await itemOf()).toBeUndefined();
      const decided = await getQueueItem(sales.app, item?.id ?? '');
      expect(decided?.outcome).toMatchObject({ decision: 'void', by: 'founder' });
      expect(await follow()).toEqual({ ...nothing, moved: 1 });
      expect(await told()).toEqual(['Voided there']);
    });

    it('also without a case, and at the moment of a decision or a check', async () => {
      await voidThere();
      expect(await follow()).toEqual({ ...nothing, moved: 1 });

      maya = await sales.streamer(leo);
      await sales.sale({ code: maya.code });
      await share('device');
      const results = await atOnce(
        sales.sql,
        (tx) =>
          tx`SELECT pg_advisory_xact_lock(hashtextextended(${`referral:${maya.creatorId}`}, 0))`,
        [
          () => voidThere().then(String, String),
          () => decide('release').then(() => 'released', String),
          () => checkReferrals(sales.app, sales.now).then(({ failed }) => String(failed.length)),
        ],
      );
      // Whoever came first has decided it; nobody waited for the other for ever.
      expect(results.join(' ')).not.toMatch(/deadlock/);
      expect(results[2]).toBe('0');
      expect(await itemOf()).toBeUndefined();
    });
  });

  it('the question waits for whoever holds the streamers, and stands in nobody’s way', async () => {
    await share('device');
    await decide('ask');
    let run: Promise<FollowedReferrals> | null = null;
    await sales.sql.begin(async (tx) => {
      // As `voidReferral` does: the streamers first, and then the invitation.
      await tx`SELECT FROM creators WHERE id = ${leo.creatorId} FOR NO KEY UPDATE`;
      run = follow();
      await someoneWaits(sales.sql);
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`referral:${maya.creatorId}`}, 0))`;
    });
    expect(await run).toEqual({ ...nothing, asked: 1 });
  });

  it('a case that is over can still be closed, and says that it is over', async () => {
    await share('device');
    await sales.app.begin(
      (tx) => tx`SELECT record_referral_void(${maya.creatorId}, 'by hand', ${ada})`,
    );
    const item = await itemOf();
    const live = await liveEvidence({ sql: sales.app, sealing: {} as never }, item as QueueItem);
    expect(live[0]?.text).toMatch(/voided or corrected/);
    await refused(decide('ask'), /^This was settled in the meantime/);
    await decide('release');
    expect(await itemOf()).toBeUndefined();
    const checks = await sales.sql`
      SELECT 1 FROM referral_checks WHERE referred_creator_id = ${maya.creatorId} AND result = 'passed'
    `;
    expect(checks).toHaveLength(0);
  });

  it('is late a week before a founder’s time is over: 30 days, or 14 after the inviter’s', async () => {
    const before = await lateIdentityChecks(sales.app, sales.now);
    await share('device');
    const late = async () => (await lateIdentityChecks(sales.app, sales.now)) - before;
    sales.later(22);
    expect(await late()).toBe(0);
    sales.later(1);
    expect(await late()).toBe(1);
    await decide('ask');
    expect(await late()).toBe(0);
    await follow();
    sales.later(60);
    // Our email has not gone out, so nobody's time has begun.
    expect(await late()).toBe(0);
    await mailGoes();
    sales.later(14 + 6);
    expect(await late()).toBe(0);
    sales.later(1);
    expect(await late()).toBe(1);
    await decide('release');
    expect(await late()).toBe(0);
  });

  it('one that goes wrong does not keep the others waiting', async () => {
    const sam = await sales.streamer(leo);
    await sales.sale({ code: sam.code });
    await share('device', [leo, maya, sam]);
    await decide('ask');
    await decide('ask', sam);
    const failing = {
      send: async () => {
        throw new Error('the queue is down');
      },
    };
    const run = await followReferrals(sales.app, {
      ...{ queue: failing, requestId: 'req_down', now: sales.now },
      words: { ask: () => notice('Asked'), released: () => notice('R'), voided: () => notice('V') },
    });
    expect(run).toMatchObject({ asked: 0, moved: 0 });
    expect(run.failed.map(({ subject }) => subject).sort()).toEqual(
      [`referral:${maya.creatorId}`, `referral:${sam.creatorId}`].sort(),
    );
    expect(await told()).toEqual([]);
    expect(await follow()).toEqual({ ...nothing, asked: 2 });
  });
});
