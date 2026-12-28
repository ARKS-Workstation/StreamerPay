import {
  balances,
  clearSales,
  milestoneMoney,
  placeHold,
  releaseHold,
  saveCreatorMailChoice,
  saveTimeZone,
} from '@sp/db';
import { seedStreamer, type SeededStreamer } from '@sp/db/fixtures';
import { beforeEach, describe, expect, it } from 'vitest';

import { moneyNoticesJob, tellOfMoney } from './money-notices';
import { useShop } from './test-shop';

/** What a streamer hears of their money by email (plan 11.4, 12.7; Creator Terms 26.1 (a)). */

const FIRST_SALE = 'First sale cleared: ';
const BANK_DETAILS = 'Where should we send your money?';

const usd = (cents: bigint) => `$${cents / 100n}.${String(cents % 100n).padStart(2, '0')}`;

describe('the emails about a streamer’s money', { timeout: 30_000 }, () => {
  const shop = useShop();
  // Each test has its own streamers, and hears of no others.
  beforeEach(() => shop.sql`UPDATE creators SET status = 'suspended'`);
  let made = 0;
  const streamer = (invitedBy?: SeededStreamer) =>
    seedStreamer(shop.sql, `told_${(made += 1)}`, invitedBy ? { invitedBy } : {});
  /** A sale with their code, paid and in the ledger; every buyer is another one. */
  const sale = async ({ code }: SeededStreamer) => {
    const order = await shop.order({ code });
    const { id } = shop.standIn.pay(order.checkoutId);
    await shop.hearAll();
    return { ...order, chargeId: id };
  };
  /** Two weeks on: what is pending has cleared. */
  const cleared = async () => {
    shop.later(14, 1);
    return clearSales(shop.app, shop.now);
  };
  const deps = () => ({ sql: shop.app, queue: shop.deps.queue, clock: () => shop.now });
  const tell = () => tellOfMoney(deps(), 'request-of-a-test');
  /** One run of the job, and what the send job then does. */
  const run = async () => {
    const told = await tell();
    await shop.post();
    return told;
  };
  const mailTo = ({ code }: SeededStreamer, subject = '') =>
    shop.outbox.sent.filter(
      (mail) =>
        mail.to === `${code.toLowerCase()}@streamer.test` && mail.subject.startsWith(subject),
    );
  const live = (to: SeededStreamer, on: boolean) => shop.sql`
    INSERT INTO live_status (creator_id, platform, is_live, since)
    VALUES (${to.creatorId}, 'twitch', ${on}, ${shop.now})
    ON CONFLICT (creator_id, platform) DO UPDATE SET is_live = ${on}
  `;

  it('asks for bank details once a sale is pending, by a link to the dashboard and nothing else', async () => {
    const maya = await streamer();
    expect(await run()).toMatchObject({ bankDetails: 0 });
    const order = await sale(maya);
    expect(await run()).toEqual({ firstSales: 0, bankDetails: 1, failures: [] });
    const [mail, ...more] = mailTo(maya);
    expect(more).toEqual([]);
    expect(mail?.subject).toBe(BANK_DETAILS);
    const { pendingCents, clearedCents } = await balances(shop.app, maya.creatorId, shop.now);
    expect([pendingCents, clearedCents]).toEqual([762n, 0n]);
    expect(mail?.text).toContain(`${usd(pendingCents)} pending`);
    expect(mail?.text).toContain('3 more Horror game sales to your payout');
    expect(mail?.text).toContain(
      'Cleared $0.00, pending $7.62, of $25.00 · 1 of 3 different buyers',
    );
    expect(mail?.html).toContain(
      'href="https://streamerpay.example/dashboard/settings/payout-details"',
    );
    expect(mail?.html).not.toMatch(/<(form|input|textarea)/i);
    // AT-36: who bought it, and for how much, is nobody's business but theirs.
    const all = `${mail?.subject} ${mail?.text} ${mail?.html}`;
    for (const secret of [order.email, order.orderId, '26.99', '29.99', order.buyerUserId]) {
      expect(all).not.toContain(secret);
    }
    // Once, whatever comes later.
    await sale(maya);
    expect(await run()).toMatchObject({ bankDetails: 0 });
    expect(mailTo(maya)).toHaveLength(1);
  });

  it('says of the first sale that cleared what it is made of, to the cent of the ledger', async () => {
    const maya = await streamer();
    const order = await sale(maya);
    await run();
    expect(mailTo(maya, FIRST_SALE)).toEqual([]);
    await cleared();
    await sale(maya);
    expect(await run()).toMatchObject({ firstSales: 1 });
    const [mail] = mailTo(maya, FIRST_SALE);
    const { reservedCents, pendingCents } = await balances(shop.app, maya.creatorId, shop.now);
    expect([reservedCents, pendingCents]).toEqual([1270n, 762n]);
    expect(mail?.subject).toBe('First sale cleared: $12.70 is yours');
    // The card on the dashboard has the same amount (11.7).
    const card = { creatorId: maya.creatorId, name: 'first_sale_cleared', now: shop.now } as const;
    expect(await milestoneMoney(shop.app, card)).toEqual({ cents: 1270n, clearsAt: null });
    expect(mail?.text).toMatch(
      /Commission, Horror game +\$7\.62\nLaunch boost +\$5\.08\nYours +\$12\.70/,
    );
    expect(mail?.text).toContain(
      `Cleared ${usd(reservedCents)}, pending ${usd(pendingCents)}, of $25.00 · 2 of 3 different buyers`,
    );
    expect(mail?.html).toContain('href="https://streamerpay.example/dashboard/money"');
    for (const secret of [order.email, order.orderId, '26.99', '29.99']) {
      expect(`${mail?.text} ${mail?.html}`).not.toContain(secret);
    }
    // The next one that clears is no news.
    await cleared();
    expect(await run()).toMatchObject({ firstSales: 0 });
    expect(mailTo(maya, FIRST_SALE)).toHaveLength(1);
  });

  it('asks for an invite where one works, and only those who want tips', async () => {
    const [maya, erik, sam, kim] = [
      ...[await streamer(), await streamer()],
      ...[await streamer(), await streamer()],
    ];
    if (!maya || !erik || !sam || !kim) throw new Error('no streamers');
    for (const one of [maya, erik, sam, kim]) await sale(one);
    await cleared();
    // Kim has not gone live with their link yet, so there is nothing to send.
    await shop.sql`
      UPDATE creators SET invite_unlocked_at = ${shop.now}
      WHERE id IN ${shop.sql([maya.creatorId, erik.creatorId, sam.creatorId])}
    `;
    await saveCreatorMailChoice(shop.app, erik.creatorId, 'nudges', false, shop.now);
    await shop.sql`
      UPDATE creators SET paused_until = ${new Date(shop.now.getTime() + 86_400_000)}
      WHERE id = ${sam.creatorId}
    `;
    expect(await run()).toMatchObject({ firstSales: 4 });
    const asked = (to: SeededStreamer) => mailTo(to, FIRST_SALE)[0]?.text.includes('/join?ref=');
    expect([maya, erik, sam, kim].map(asked)).toEqual([true, false, false, false]);
    const text = mailTo(maya, FIRST_SALE)[0]?.text;
    expect(text).toContain(`https://streamerpay.example/join?ref=${maya.code}`);
    expect(text).toContain('we pay you 5% of that sale after sales tax and card fees');
    expect(text).toContain('That does not reduce what you get');
  });

  it('waits for the end of a stream, and no longer than a day', async () => {
    const [maya, erik] = [await streamer(), await streamer()];
    for (const one of [maya, erik]) await sale(one);
    await run();
    await cleared();
    for (const one of [maya, erik]) await live(one, true);
    expect(await run()).toMatchObject({ firstSales: 0 });
    await live(maya, false);
    shop.later(0, 1);
    expect(await run()).toMatchObject({ firstSales: 1 });
    expect(mailTo(maya, FIRST_SALE)).toHaveLength(1);
    // A channel that is on day and night would never hear of it.
    shop.later(0, 22);
    expect(await run()).toMatchObject({ firstSales: 0 });
    shop.later(0, 1);
    expect(await run()).toMatchObject({ firstSales: 1 });
    expect(mailTo(erik, FIRST_SALE)).toHaveLength(1);
  });

  it('does not say what is no longer so when its turn comes', async () => {
    const [maya, erik] = [await streamer(), await streamer()];
    const first = await sale(maya);
    await sale(erik);
    // Before the email about bank details goes, Erik gives us his.
    expect(await tell()).toMatchObject({ bankDetails: 2 });
    await shop.sql`
      INSERT INTO payout_profiles (creator_id, version, bank_details_encrypted, ending_encrypted,
        key_version, account_hmac, details_hmac, account_end_hmac, hmac_key_version, payout_name, country)
      VALUES (${erik.creatorId}, 1, ${Buffer.alloc(48, 5)}, ${Buffer.alloc(32, 5)}, 1,
              ${'f'.repeat(64)}, ${'f'.repeat(64)}, ${'f'.repeat(64)}, 1, 'Test Payee', 'SE')
    `;
    await shop.post();
    expect([mailTo(maya).length, mailTo(erik).length]).toEqual([1, 0]);
    // And the sale that cleared is refunded before the email about it goes.
    await cleared();
    expect(await tell()).toMatchObject({ firstSales: 2, bankDetails: 0 });
    shop.standIn.refund(first.chargeId);
    await shop.hearAll();
    await shop.post();
    expect(mailTo(maya, FIRST_SALE)).toEqual([]);
    expect(mailTo(erik, FIRST_SALE)).toHaveLength(1);
    const stopped = await shop.sql<{ template: string; because: string }[]>`
      SELECT template_id AS template, cancel_reason AS because FROM messages
      WHERE creator_id IN ${shop.sql([maya.creatorId, erik.creatorId])} AND cancel_reason IS NOT NULL
      ORDER BY template_id
    `;
    expect(stopped.map((row) => ({ ...row }))).toEqual([
      { template: 'money.bank_details', because: 'overtaken' },
      { template: 'money.first_sale_cleared', because: 'overtaken' },
    ]);
  });

  it('goes by the first sale that is still theirs', async () => {
    const maya = await streamer();
    const recruit = await streamer(maya);
    await shop.sql`
      INSERT INTO referral_checks (referred_creator_id, referrer_creator_id, result, matches, actor)
      VALUES (${recruit.creatorId}, ${maya.creatorId}, 'passed', '{}', 'system:test')
    `;
    const first = await sale(maya);
    await sale(recruit);
    shop.later(0, 2);
    await sale(maya);
    shop.later(13, 23);
    await clearSales(shop.app, shop.now);
    // The first one was refunded right after it cleared, by one of us: nothing of it is left.
    shop.standIn.refund(first.chargeId);
    await shop.hearAll();
    // Of a streamer they invited one has cleared, which is no sale of theirs.
    expect((await balances(shop.app, maya.creatorId, shop.now)).reservedCents).toBe(127n);
    expect(await run()).toMatchObject({ firstSales: 1 });
    expect(mailTo(maya, FIRST_SALE)).toEqual([]);
    // The time of the next one is over as well, and the job has not looked at it yet.
    shop.later(0, 2);
    expect(await run()).toMatchObject({ firstSales: 0 });
    await clearSales(shop.app, shop.now);
    expect(await run()).toMatchObject({ firstSales: 1 });
    const { reservedCents, reversedCents } = await balances(shop.app, maya.creatorId, shop.now);
    // The share in the other sale is there too, and has no part in what the email says.
    expect([reservedCents, reversedCents]).toEqual([1270n + 127n, 1270n]);
    expect(mailTo(maya, FIRST_SALE)[0]?.subject).toBe('First sale cleared: $12.70 is yours');

    // Nothing is said of one that is on hold, nor of one of which there is nothing left.
    const [erik, sam] = [await streamer(), await streamer()];
    const [disputed, gone] = [await sale(erik), await sale(sam)];
    await cleared();
    const change = { reason: 'partial_dispute', actor: 'system:test', now: shop.now } as const;
    await shop.sql.begin((tx) => placeHold(tx, { orderId: disputed.orderId }, change));
    shop.standIn.refund(gone.chargeId);
    await shop.hearAll();
    expect(await run()).toMatchObject({ firstSales: 0 });
    await shop.sql.begin((tx) => releaseHold(tx, { orderId: disputed.orderId }, change));
    expect(await run()).toMatchObject({ firstSales: 1 });
    expect(mailTo(erik, FIRST_SALE)).toHaveLength(1);
  });

  it('names the days as they are where the streamer lives, by their time zone', async () => {
    const [maya, tui] = [await streamer(), await streamer()];
    await saveTimeZone(shop.app, tui.creatorId, 'Pacific/Pago_Pago', shop.now);
    // Five in the morning in UTC is six in the evening of the day before in Pago Pago.
    const DAY = 86_400_000;
    shop.now = new Date(Math.ceil(shop.now.getTime() / DAY) * DAY + DAY + DAY * (5 / 24));
    for (const one of [maya, tui]) await sale(one);
    expect(await run()).toMatchObject({ bankDetails: 2 });
    const on = (date: Date) =>
      date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
    const old = new Date(shop.now.getTime() + 30 * DAY);
    const days = [maya, tui].map(
      (one) => /turns 30 days on (\w+ \d+)/.exec(mailTo(one)[0]?.text ?? '')?.[1],
    );
    expect(days).toEqual([on(old), on(new Date(old.getTime() - DAY))]);
  });

  it('does not give away the sale of the only streamer that they invited', async () => {
    const maya = await streamer();
    const recruit = await streamer(maya);
    await sale(recruit);
    expect((await balances(shop.app, maya.creatorId, shop.now)).pendingCents).toBe(127n);
    await run();
    expect([mailTo(maya).length, mailTo(recruit).length]).toEqual([0, 1]);
    // Their total moves with the batch of the month (Creator Terms 36.18), and so does this.
    shop.later(1);
    await shop.sql`
      INSERT INTO payout_batches (period, created_at, cutoff_at)
      VALUES ('2031-01-01', ${shop.now}, ${shop.now})
    `;
    expect(await run()).toMatchObject({ bankDetails: 1 });
    expect(mailTo(maya)[0]?.text).toContain('$1.27 pending');
    expect(mailTo(maya)[0]?.text).toContain('On the way to your payout');
  });

  it('leaves out whoever has no account to look at any more, and old news', async () => {
    const [maya, erik, sam] = [await streamer(), await streamer(), await streamer()];
    for (const one of [maya, erik, sam]) await sale(one);
    await cleared();
    await shop.sql`UPDATE creators SET status = 'suspended' WHERE id = ${maya.creatorId}`;
    await shop.sql`UPDATE creators SET status = 'paused' WHERE id = ${erik.creatorId}`;
    // Three days in which nothing went out.
    shop.later(3, 1);
    const kim = await streamer();
    await sale(kim);
    expect(await run()).toMatchObject({ firstSales: 0, bankDetails: 3 });
    expect([maya, erik, sam, kim].map((one) => mailTo(one).length)).toEqual([0, 1, 1, 1]);
  });

  it('writes to nobody whose account is suspended at that moment', async () => {
    const maya = await streamer();
    await sale(maya);
    const running = await shop.sql.begin(async (tx) => {
      await tx`UPDATE creators SET status = 'suspended' WHERE id = ${maya.creatorId}`;
      const told = tell();
      await shop.someoneWaits();
      return { told };
    });
    expect(await running.told).toMatchObject({ bankDetails: 0, failures: [] });
  });

  it('tells each once when two runs meet', async () => {
    const maya = await streamer();
    await sale(maya);
    const both = await Promise.all([tell(), tell()]);
    expect(both.map(({ bankDetails }) => bankDetails).sort()).toEqual([0, 1]);
    await shop.post();
    expect(mailTo(maya)).toHaveLength(1);
  });

  it('tells everybody else when one fails, and that one the next time', async () => {
    const [maya, erik] = [await streamer(), await streamer()];
    for (const one of [maya, erik]) await sale(one);
    let calls = 0;
    const queue = {
      send: (...input: Parameters<typeof shop.deps.queue.send>) => {
        calls += 1;
        if (calls === 1) throw new Error('the queue is away');
        return shop.deps.queue.send(...input);
      },
    };
    const job = moneyNoticesJob({ ...deps(), queue });
    const strike = () =>
      job.handler(
        {},
        {
          ...shop.context,
          ...{ jobId: 'job', retryCount: 0, signal: new AbortController().signal },
        },
      );
    expect([job.name, job.cron]).toEqual(['money-notices', '4-59/10 * * * *']);
    shop.logged.length = 0;
    await expect(strike()).rejects.toThrow('1 streamers could not be told');
    await shop.post();
    expect(mailTo(maya).length + mailTo(erik).length).toBe(1);
    await strike();
    await shop.post();
    expect([mailTo(maya).length, mailTo(erik).length]).toEqual([1, 1]);
    // The log has numbers, and nothing about anybody.
    const log = shop.logged.join('\n');
    expect(log).toContain('"bankDetails":1');
    for (const one of [maya, erik]) {
      expect(log).not.toContain(one.creatorId);
      expect(log.toLowerCase()).not.toContain(one.code.toLowerCase());
    }
    expect(log).not.toMatch(/7\.62|762/);
  });
});
