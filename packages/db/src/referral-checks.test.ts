import { beforeEach, describe, expect, it } from 'vitest';

import { balances } from './balances';
import { seedPayoutProfile, type SeededOrder, type SeededStreamer } from './fixtures';
import { decideQueueItem, openQueueItems, readUpTo } from './founder-queue';
import { QUEUE_KINDS } from './queue-kinds';
import { unpaidShares } from './referral-cases';
import { checkReferral, checkReferrals, checkReferralsOf } from './referral-checks';
import { atOnce, leftAndCameBack, payOut, recordReferralVoid } from './test-helpers';
import { useSales } from './test-sales';

const DAY = 86_400_000;
/** What a bank account, a card, a device or an address is to us: something that never repeats. */
let made = 0;
const hash = () => (made += 1).toString(16).padStart(64, '0');

/** Whether an inviter and the streamer they invited are two people (plan 12.3, P33). */
describe('the referral identity check', () => {
  const sales = useSales();

  let leo: SeededStreamer;
  let maya: SeededStreamer;

  /** What somebody wants to be paid to. */
  const payTo = (
    { creatorId }: SeededStreamer,
    { account = hash(), end = hash(), name = `Payee ${hash()}`, keyVersion = 1 } = {},
  ) =>
    seedPayoutProfile(sales.sql, creatorId, {
      ...{ account, end, name, keyVersion, createdAt: sales.now },
    });
  /** Somebody opens their dashboard on a device, or from an address. */
  const opens = async (
    { userId }: SeededStreamer,
    kind: 'device' | 'ip',
    value: string,
    { daysAgo = 0, keyVersion = 1 } = {},
  ) => {
    await sales.sql`
      INSERT INTO account_sightings (user_id, kind, value_hash, key_version, seen_at)
      VALUES (${userId}, ${kind}, ${value}, ${kind === 'ip' ? keyVersion : null},
        ${new Date(sales.now.getTime() - daysAgo * DAY)})
    `;
  };
  /** Somebody buys a game for themselves. */
  const buys = ({ userId }: SeededStreamer, wanted: Parameters<typeof sales.paid>[0]) =>
    sales.paid({ buyer: { userId }, ...wanted });

  const check = () =>
    sales.app.begin((tx) =>
      checkReferral(tx, { referrerId: leo.creatorId, recruitId: maya.creatorId }, sales.now),
    );
  /** Every row about the two, oldest first. */
  const rows = async () =>
    (
      await sales.sql<{ result: string; matches: string[]; actor: string }[]>`
        SELECT result, matches, actor FROM referral_checks
        WHERE referrer_creator_id = ${leo.creatorId} AND referred_creator_id = ${maya.creatorId}
        ORDER BY created_at, id
      `
    ).map(({ result, matches, actor }) => [result, matches.join(' '), actor.split(':')[0]]);
  /** What waits for the founders about these two: its kind, whom it is about, what it says. */
  const items = async () => {
    const about = new Map([
      [`referral:${maya.creatorId}`, 'the two'],
      [`creator:${leo.creatorId}`, 'the inviter'],
      [`creator:${maya.creatorId}`, 'the invited'],
    ]);
    const { items: open } = await openQueueItems(sales.app, { limit: 500 });
    return open
      .filter(({ subject }) => about.has(subject))
      .map(({ kind, subject, evidence, urgent }) => {
        return [kind, about.get(subject), QUEUE_KINDS[kind].title(evidence), urgent];
      })
      .sort();
  };
  const held = async () => {
    const { heldCents, holds } = await balances(sales.app, leo.creatorId, sales.now);
    return [heldCents, holds.map(({ reason }) => reason)];
  };

  beforeEach(async () => {
    leo = await sales.streamer();
    maya = await sales.streamer(leo);
    await sales.sale({ code: maya.code });
    sales.later(14);
  });

  it('two people: the share is held until both have payout details, and then it is not', async () => {
    expect(await held()).toEqual([127n, ['referral_check']]);
    expect(await check()).toEqual({ result: 'waits', matches: [], changed: false });
    await payTo(leo);
    expect(await check()).toMatchObject({ result: 'waits', changed: false });
    expect(await rows()).toEqual([]);
    expect(await held()).toEqual([127n, ['referral_check']]);
    await payTo(maya);
    expect(await check()).toEqual({ result: 'passed', matches: [], changed: true });
    expect(await held()).toEqual([0n, []]);
    // A second look finds nothing new, writes nothing, and nobody has anything to decide.
    sales.later(1);
    expect(await check()).toEqual({ result: 'passed', matches: [], changed: false });
    expect(await rows()).toEqual([['passed', '', 'system']]);
    expect(await items()).toEqual([]);
  });

  describe('a hard match holds the share, and both accounts are flagged', () => {
    it('AT-24 one bank account, also one that they had before', async () => {
      const account = hash();
      await payTo(leo, { account });
      await payTo(leo);
      await payTo(maya, { account });
      expect(await check()).toEqual({ result: 'hard', matches: ['bank_account'], changed: true });
      expect(await held()).toEqual([127n, ['referral_check']]);
      expect(await items()).toEqual([
        [
          'fraud_flag',
          'the invited',
          expect.stringMatching(/^The same bank account as the /),
          false,
        ],
        ['fraud_flag', 'the inviter', 'The same bank account as a streamer they invited', false],
        ['identity_check', 'the two', 'Same bank account', true],
      ]);
    });

    it('one card on their own orders, before either has payout details', async () => {
      const cardFingerprint = `fp_${hash()}`;
      await buys(leo, { cardFingerprint });
      await buys(maya, { cardFingerprint, game: 'cozy' });
      expect(await check()).toEqual({ result: 'hard', matches: ['card'], changed: true });
      expect((await items()).map(([kind]) => kind)).toEqual([
        ...['fraud_flag', 'fraud_flag', 'identity_check'],
      ]);
    });

    it('or on an account that one of them deleted, and came back (30.7)', async () => {
      const [cardFingerprint, deviceHash, address] = [`fp_${hash()}`, hash(), hash()];
      const ip = [{ hash: address, keyVersion: 1 }];
      await buys(leo, { cardFingerprint, deviceHash, ip });
      await leftAndCameBack(sales.sql, leo);
      await buys(maya, { cardFingerprint, deviceHash, ip, game: 'cozy' });
      const { result, matches } = (await check()) ?? {};
      expect([result, matches?.toSorted()]).toEqual(['hard', ['card', 'device', 'ip']]);
    });

    it('but two accounts under different keys say nothing, so the share goes on waiting', async () => {
      await payTo(leo, { keyVersion: 1 });
      await payTo(maya, { keyVersion: 1 });
      await payTo(maya, { keyVersion: 2 });
      expect(await check()).toEqual({ result: 'waits', matches: [], changed: false });
      expect(await held()).toEqual([127n, ['referral_check']]);
      await payTo(leo, { keyVersion: 2 });
      expect(await check()).toMatchObject({ result: 'passed' });
    });

    it('nor a card that only one of them used, or that nobody paid with', async () => {
      const cardFingerprint = `fp_${hash()}`;
      await buys(leo, { cardFingerprint });
      await sales.paid({ code: maya.code, cardFingerprint });
      await payTo(leo);
      await payTo(maya);
      expect(await check()).toMatchObject({ result: 'passed' });
    });
  });

  describe('a soft match holds the share and waits for the weekly review', () => {
    it('one payout name, however it is written', async () => {
      await payTo(leo, { name: 'Maya Lind' });
      await payTo(maya, { name: 'LIND, MÄYA' });
      expect(await check()).toEqual({ result: 'soft', matches: ['payout_name'], changed: true });
      expect(await held()).toEqual([127n, ['referral_check']]);
      expect(await items()).toEqual([['identity_check', 'the two', 'Same payout name', false]]);
    });

    it('one account that was given in two ways, or two that end alike', async () => {
      const [end, account] = [hash(), hash()];
      await payTo(leo, { end, account });
      await payTo(maya, { end });
      const match = ['bank_account_alike'];
      expect(await check()).toEqual({ result: 'soft', matches: match, changed: true });
      expect(await held()).toEqual([127n, ['referral_check']]);
      expect(await items()).toEqual([
        ['identity_check', 'the two', 'Same end of the bank account number', false],
      ]);
      // Then the very same one: that is hard, and the end says nothing more.
      await payTo(maya, { end, account });
      expect(await check()).toMatchObject({ result: 'hard', changed: true });
      expect((await rows()).at(-1)?.[1]).toBe('bank_account bank_account_alike');
    });

    it('one device: on their dashboards, or of their own orders', async () => {
      const [device, other] = [hash(), hash()];
      await opens(leo, 'device', device, { daysAgo: 80 });
      await opens(maya, 'device', other);
      expect(await check()).toMatchObject({ result: 'waits' });
      await buys(maya, { deviceHash: device });
      expect(await check()).toEqual({ result: 'soft', matches: ['device'], changed: true });
    });

    it('one internet address, for 30 days, under one key', async () => {
      const address = hash();
      await opens(leo, 'ip', address, { daysAgo: 31 });
      await opens(maya, 'ip', address);
      expect(await check()).toMatchObject({ result: 'waits' });
      await opens(leo, 'ip', address, { daysAgo: 29, keyVersion: 2 });
      expect(await check()).toMatchObject({ result: 'waits' });
      await buys(leo, { ip: [{ hash: address, keyVersion: 1 }] });
      expect(await check()).toEqual({ result: 'soft', matches: ['ip'], changed: true });
    });

    it('goes on waiting when it is no longer seen, and more of it is added', async () => {
      const address = hash();
      await opens(leo, 'ip', address);
      await opens(maya, 'ip', address);
      await check();
      sales.later(40);
      expect(await check()).toEqual({ result: 'soft', matches: ['ip'], changed: false });
      await payTo(leo, { name: 'Maya Lind' });
      await payTo(maya, { name: 'Maya Lind' });
      expect(await check()).toEqual({
        ...{ result: 'soft', matches: ['payout_name', 'ip'], changed: true },
      });
      expect(await rows()).toEqual([
        ['soft', 'ip', 'system'],
        ['soft', 'payout_name ip', 'system'],
      ]);
      // One item about the two; what is known by now is read when it is opened.
      expect(await items()).toEqual([
        ['identity_check', 'the two', 'Same IP address within 30 days', false],
      ]);
      // A hard match on top of it flags both. The case was open and told nobody at once, so a flag does.
      const account = hash();
      await payTo(leo, { account });
      await payTo(maya, { account });
      expect(await check()).toMatchObject({
        ...{ result: 'hard', matches: ['bank_account', 'payout_name', 'ip'], changed: true },
      });
      expect((await items()).map(([kind, whose, , urgent]) => [kind, whose, urgent])).toEqual([
        ['fraud_flag', 'the invited', false],
        ['fraud_flag', 'the inviter', true],
        ['identity_check', 'the two', false],
      ]);
    });
  });

  it('a founder decides about what they have seen, and not about what was found since', async () => {
    const [device, account] = [hash(), hash()];
    await opens(leo, 'device', device);
    await opens(maya, 'device', device);
    await check();
    const { items: open } = await openQueueItems(sales.app, { limit: 500 });
    const item = open.find(({ subject }) => subject === `referral:${maya.creatorId}`);
    if (!item) throw new Error('no case');
    const { userId: founderId } = await sales.streamer();
    await sales.sql`INSERT INTO founders (user_id) VALUES (${founderId})`;
    const release = (seen: string | null) =>
      decideQueueItem(sales.app, item.id, {
        ...{ founderId, decision: 'release', readUpTo: seen ?? '', now: sales.now },
      });
    const seen = await readUpTo(sales.app, item);

    // The page is still open when both want to be paid to one bank account.
    await payTo(leo, { account });
    await payTo(maya, { account });
    await check();
    await expect(release(seen)).rejects.toMatchObject({ code: 'more_to_read' });
    expect(await held()).toEqual([127n, ['referral_check']]);
    await release(await readUpTo(sales.app, item));
    expect(await held()).toEqual([0n, []]);
    expect(await rows()).toEqual([
      ['soft', 'device', 'system'],
      ['hard', 'bank_account device', 'system'],
      ['passed', 'bank_account device', 'founder'],
    ]);
  });

  it('what a founder accepted never holds the shares again, and something else does', async () => {
    const [device, account] = [hash(), hash()];
    await opens(leo, 'device', device);
    await opens(maya, 'device', device);
    await check();
    await sales.sql`
      INSERT INTO referral_checks (referrer_creator_id, referred_creator_id, result, matches, actor,
        created_at)
      VALUES (${leo.creatorId}, ${maya.creatorId}, 'passed', '{device}', 'founder:somebody',
        ${sales.later(1)})
    `;
    expect(await held()).toEqual([0n, []]);
    expect(await check()).toEqual({ result: 'passed', matches: [], changed: false });
    await payTo(leo, { account });
    await payTo(maya, { account });
    expect(await check()).toEqual({ result: 'hard', matches: ['bank_account'], changed: true });
    expect(await held()).toEqual([127n, ['referral_check']]);
  });

  it('a look at a clock that is behind still counts as the newest', async () => {
    await payTo(leo);
    await payTo(maya);
    await check();
    const device = hash();
    await opens(leo, 'device', device);
    await opens(maya, 'device', device);
    sales.later(-1);
    expect(await check()).toMatchObject({ result: 'soft' });
    sales.later(1);
    expect(await held()).toEqual([127n, ['referral_check']]);
  });

  it('several at once find the same thing once', async () => {
    const device = hash();
    await opens(leo, 'device', device);
    await opens(maya, 'device', device);
    // Until all three have come as far as they can, nobody writes anything down.
    const found = await atOnce(sales.sql, (tx) => tx`LOCK TABLE referral_checks IN SHARE MODE`, [
      check,
      check,
      check,
    ]);
    expect(found.map((one) => one?.changed).sort()).toEqual([false, false, true]);
    expect(await rows()).toHaveLength(1);
  });

  it('says nothing of an invitation that was voided', async () => {
    await payTo(leo);
    await payTo(maya);
    await recordReferralVoid(sales.sql, maya.creatorId);
    expect(await check()).toBeNull();
    expect(await rows()).toEqual([]);
  });

  describe('of everybody', () => {
    const run = async () => {
      const { checked, changed, failed } = await checkReferrals(sales.app, sales.now);
      return [checked, changed, failed.length];
    };
    /** Settles what the tests before this one left. */
    beforeEach(async () => {
      await sales.sql`INSERT INTO founders (user_id) VALUES (${leo.userId})`;
      await sales.sql`
        INSERT INTO referral_voids (referred_creator_id, reason, confirmed_by)
        SELECT r.referred_creator_id, 'over', ${leo.userId} FROM referrals r
        WHERE r.referred_creator_id <> ${maya.creatorId} ON CONFLICT DO NOTHING
      `;
    });

    it('checks whoever has a share that is not paid, and nobody without one', async () => {
      const [sam, kim] = [await sales.streamer(leo), await sales.streamer(leo)];
      const device = hash();
      // Nothing is at stake between Leo and Sam yet, whatever they have in common.
      for (const one of [leo, sam]) await opens(one, 'device', device);
      await payTo(leo);
      await payTo(maya);
      expect(await run()).toEqual([1, 1, 0]);
      expect(await rows()).toEqual([['passed', '', 'system']]);
      // Sam sells something, and what Kim sold was refunded.
      await sales.sale({ code: sam.code });
      await sales.refundAll(await sales.sale({ code: kim.code }));
      expect(await run()).toEqual([2, 1, 0]);
      expect(await run()).toEqual([2, 0, 0]);
    });

    it('leaves out a share that was paid or has left for the bank', async () => {
      const [share] = await sales.sql<{ id: string }[]>`
        SELECT id FROM ledger_entries WHERE account_id = ${leo.creatorId} AND line = 'referral'
      `;
      const payoutId = await payOut(sales.sql, leo.creatorId, [share?.id ?? ''], {
        ...{ to: 'exported', inFile: true },
        whileIncluded: async () => {
          expect(await run()).toEqual([1, 0, 0]);
        },
      });
      // It is in a file that no founder has taken along yet, so a match can still keep it back.
      expect(await run()).toEqual([1, 0, 0]);
      await sales.sql`UPDATE payouts SET left_at = ${sales.now} WHERE id = ${payoutId}`;
      expect(await run()).toEqual([0, 0, 0]);
    });

    it('counts one that the company bore while it was at the bank, once its payout has come back', async () => {
      const [share] = await sales.sql<{ id: string; orderId: string }[]>`
        SELECT id, order_id AS "orderId" FROM ledger_entries
        WHERE account_id = ${leo.creatorId} AND line = 'referral'
      `;
      const { id = '', orderId = '' } = share ?? {};
      const payoutId = await payOut(sales.sql, leo.creatorId, [id], { to: 'exported' });
      await sales.refundAll({ orderId } as SeededOrder);
      const pair = { referrerId: leo.creatorId, recruitId: maya.creatorId };
      expect([await unpaidShares(sales.app, pair), await run()]).toEqual([0, [0, 0, 0]]);
      await sales.sql.begin(async (tx) => {
        await tx`
          UPDATE payouts SET status = 'failed', failure = 'returned', failed_at = now(),
            failure_reason = 'Closed.' WHERE id = ${payoutId}
        `;
        await tx`UPDATE payout_items SET released_at = now() WHERE payout_id = ${payoutId}`;
      });
      expect([await unpaidShares(sales.app, pair), await run()]).toEqual([127, [1, 0, 0]]);
    });

    it('goes on after one that went wrong, and says which', async () => {
      const sam = await sales.streamer(leo);
      await sales.sale({ code: sam.code });
      for (const one of [leo, maya, sam]) await payTo(one);
      await sales.sql`
        CREATE FUNCTION fails() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'no'; END $$
      `;
      await sales.sql.unsafe(`
        CREATE TRIGGER fails BEFORE INSERT ON referral_checks FOR EACH ROW
        WHEN (NEW.referred_creator_id = '${maya.creatorId}') EXECUTE FUNCTION fails()
      `);
      const { checked, changed, failed } = await checkReferrals(sales.app, sales.now);
      expect([checked, changed]).toEqual([1, 1]);
      expect(failed).toMatchObject([{ referrerId: leo.creatorId, recruitId: maya.creatorId }]);
      await sales.sql`DROP TRIGGER fails ON referral_checks`;
      await sales.sql`DROP FUNCTION fails()`;
      expect(await run()).toEqual([2, 1, 0]);
    });

    it('checks one streamer with both sides, as they save their payout details', async () => {
      const [ada, sam] = [await sales.streamer(), await sales.streamer(maya)];
      // Two others who could be compared as well, but have nothing to do with it.
      const kim = await sales.streamer(ada);
      for (const one of [sam, kim]) await sales.sale({ code: one.code });
      for (const one of [leo, sam, ada, kim]) await payTo(one);
      await payTo(maya);
      await sales.app.begin((tx) => checkReferralsOf(tx, maya.creatorId, sales.now));
      const passed = await sales.sql<{ one: string; other: string }[]>`
        SELECT referrer_creator_id AS one, referred_creator_id AS other FROM referral_checks
        WHERE result = 'passed' AND referred_creator_id IN ${sales.sql(
          [maya, sam, kim].map(({ creatorId }) => creatorId),
        )}
      `;
      expect(passed.map(({ one, other }) => [one, other]).sort()).toEqual(
        [
          [leo.creatorId, maya.creatorId],
          [maya.creatorId, sam.creatorId],
        ].sort(),
      );
    });

    it('two who save one bank account at the same moment do not miss each other', async () => {
      const account = hash();
      const saves = (one: SeededStreamer) => () =>
        sales.app.begin(async (tx) => {
          await seedPayoutProfile(tx, one.creatorId, { account, name: 'Somebody Else' });
          await checkReferralsOf(tx, one.creatorId, sales.now);
        });
      await atOnce(
        sales.sql,
        (tx) =>
          tx`SELECT pg_advisory_xact_lock(hashtextextended(${`referral:${maya.creatorId}`}, 0))`,
        [saves(leo), saves(maya)],
      );
      expect(await rows()).toEqual([['hard', 'bank_account payout_name', 'system']]);
    });
  });
});
