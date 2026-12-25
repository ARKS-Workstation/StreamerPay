import { randomUUID } from 'node:crypto';

import { decideQueueItem, openQueueItems } from '@sp/db';
import { seedStreamer, type SeededStreamer } from '@sp/db/fixtures';
import { beforeAll, describe, expect, it } from 'vitest';

import type { JobDefinition } from './jobs';
import { followReferralsJob, identityChecksJob } from './referrals';
import { useShop } from './test-shop';

describe('who is who (plan 12.3, 13; Creator Terms 8.3 and 36)', () => {
  const shop = useShop();
  const jobs = () => {
    const { app: sql, deps, alerter } = shop;
    const clock = () => shop.now;
    return {
      checks: identityChecksJob({ sql, alerter, clock }),
      cases: followReferralsJob({
        ...{ sql, queue: deps.queue, origin: 'https://streamerpay.example', clock },
      }),
    };
  };
  const run = (job: JobDefinition<Record<string, never>>) =>
    job.handler(
      {},
      {
        ...shop.context,
        ...{ jobId: 'job', retryCount: 0, signal: new AbortController().signal },
      },
    );
  const [check, follow] = [() => run(jobs().checks), () => run(jobs().cases)];

  let founderId = '';
  beforeAll(async () => {
    const [founder] = await shop.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES ('ada@group.test', 'ada@group.test')
      RETURNING id
    `;
    founderId = founder?.id ?? '';
    await shop.sql`INSERT INTO founders (user_id) VALUES (${founderId})`;
  });

  /** Somebody who invited a streamer, that streamer, and one sale of theirs, paid under `name`. */
  const pair = async (name = 'Kim Buyer') => {
    const tag = randomUUID().slice(0, 6);
    const leo = await seedStreamer(shop.sql, `leo_${tag}`);
    const maya = await seedStreamer(shop.sql, `maya_${tag}`, { invitedBy: leo });
    const order = await shop.order({ code: maya.code });
    shop.standIn.pay(order.checkoutId, { name });
    await shop.hearAll();
    return { leo, maya, order };
  };
  const oneDevice = async (...people: SeededStreamer[]) => {
    const device = randomUUID().replaceAll('-', '').repeat(2);
    for (const { userId } of people) {
      await shop.sql`
        INSERT INTO account_sightings (user_id, kind, value_hash, seen_at)
        VALUES (${userId}, 'device', ${device}, ${shop.now})
      `;
    }
  };
  const caseOf = async ({ creatorId }: SeededStreamer) =>
    (await openQueueItems(shop.app, { limit: 500 })).items.find(
      ({ subject }) => subject === `referral:${creatorId}`,
    );
  const decide = async (recruit: SeededStreamer, decision: string) =>
    decideQueueItem(shop.app, (await caseOf(recruit))?.id ?? '', {
      ...{ founderId, decision, reason: 'We looked at both', now: shop.now },
    });
  /** The emails to somebody, as they went out. */
  const mailsTo = async (one: SeededStreamer) => {
    await shop.post();
    return shop.outbox.sent.filter(({ to }) => to === `${one.code.toLowerCase()}@streamer.test`);
  };

  it('compares once a day, and does what founders decided once an hour', () => {
    const { checks, cases } = jobs();
    expect([checks.name, checks.cron]).toEqual(['identity-checks', '38 5 * * *']);
    expect([cases.name, cases.cron]).toEqual(['referral-cases', '12 * * * *']);
  });

  it('AT-24 a match, the question, 14 days, and a void: the inviter reads each in plain words', async () => {
    const { leo, maya, order } = await pair();
    await oneDevice(leo, maya);
    await check();
    expect(shop.logged.at(-1)).toContain('"checked":1,"changed":1,"ownPurchases":0');
    await decide(maya, 'ask');
    await follow();
    expect(shop.logged.at(-1)).toContain('"asked":1,"told":0,"moved":0');
    const [asked] = await mailsTo(leo);
    expect(asked?.subject).toBe('Your referral shares are on hold');
    const until = new Date(shop.now.getTime() + 14 * 86_400_000);
    const day = until.toLocaleDateString('en-US', {
      ...{ month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' },
    });
    const text = (asked?.text ?? '').replace(/\s+/g, ' ');
    expect(text).toContain(`What we need from you: an explanation by ${day}.`);
    expect(text).toContain('a streamer you invited have the same device.');
    // What matches, and never with whom.
    expect(JSON.stringify(asked).toLowerCase()).not.toContain(maya.code.toLowerCase());

    shop.later(14, 1);
    await decide(maya, 'void');
    await follow();
    const mails = await mailsTo(leo);
    expect(mails.map(({ subject }) => subject)).toEqual([
      'Your referral shares are on hold',
      'Your referral share from one account has ended',
    ]);
    expect(mails.at(-1)?.text.replace(/\s+/g, ' ')).toContain(
      'Both accounts were used on the same device.',
    );
    expect((await shop.ledger(order.orderId)).slice(-2)).toEqual([
      ['void', 'void_transfer', leo.creatorId, -127],
      ['void', 'void_transfer', 'platform', 127],
    ]);
    // A run with nothing to do says nothing.
    const said = shop.logged.length;
    await follow();
    expect(shop.logged).toHaveLength(said);
  });

  it('released after the question: the inviter reads that the shares are theirs', async () => {
    const { leo, maya } = await pair();
    await oneDevice(leo, maya);
    await check();
    await decide(maya, 'ask');
    await follow();
    await decide(maya, 'release');
    await follow();
    expect((await mailsTo(leo)).map(({ subject }) => subject)).toEqual([
      'Your referral shares are on hold',
      'Your referral shares are no longer on hold',
    ]);
  });

  it('finds a streamer’s own purchase by the name on the payment, and names nobody', async () => {
    const { maya, order } = await pair('Maya Q. Öberg');
    const { order: another } = await pair('Kim Buyer');
    const before = shop.logged.length;
    await check();
    expect((await shop.row(order.orderId)).attribution).toBe('credited');
    await shop.sql`
      INSERT INTO payout_profiles (creator_id, version, bank_details_encrypted, key_version,
        account_hmac, hmac_key_version, payout_name, country, created_at)
      VALUES (${maya.creatorId}, 1, ${Buffer.alloc(48, 5)}, 1, ${'ab'.repeat(32)}, 1,
        'OBERG MAYA Q', 'SE', ${shop.now})
    `;
    await check();
    expect(await shop.row(order.orderId)).toMatchObject({
      ...{ attribution: 'self_purchase', attribution_reasons: ['payout_name'] },
    });
    expect((await shop.row(another.orderId)).attribution).toBe('credited');
    const said = shop.logged.slice(before).join('\n');
    expect(said).toContain('"ownPurchases":1');
    expect(said.toLowerCase()).not.toMatch(/maya|berg|kim|@/);
  });

  it('tells the founders a week before their time for a match is over', async () => {
    const { leo, maya } = await pair();
    await oneDevice(leo, maya);
    await check();
    shop.alerts.length = 0;
    shop.later(22);
    await check();
    expect(shop.alerts).toEqual([]);
    shop.later(1);
    await check();
    await check();
    expect(shop.alerts).toHaveLength(1);
    expect(shop.alerts[0]).toMatchObject({ key: 'identity_checks_late', detail: { cases: 1 } });
    // Once it is decided that is over, and the next one is told anew.
    await decide(maya, 'release');
    await check();
    const next = await pair();
    await oneDevice(next.leo, next.maya);
    await check();
    shop.later(23);
    await check();
    expect(shop.alerts).toHaveLength(2);
    await decide(next.maya, 'release');
  });

  it('fails aloud when something went wrong, by its ID, after all the rest was done', async () => {
    const [one, other] = [await pair(), await pair()];
    await oneDevice(one.leo, one.maya);
    await oneDevice(other.leo, other.maya);
    const breaks = (table: string, when: string) =>
      shop.sql.unsafe(`
        CREATE FUNCTION fails() RETURNS trigger LANGUAGE plpgsql AS
          $$ BEGIN RAISE EXCEPTION 'no'; END $$;
        CREATE TRIGGER fails BEFORE INSERT ON ${table} FOR EACH ROW
          WHEN (${when}) EXECUTE FUNCTION fails();
      `);
    const mend = (table: string) =>
      shop.sql.unsafe(`DROP TRIGGER fails ON ${table}; DROP FUNCTION fails();`);
    await breaks('referral_checks', `NEW.referred_creator_id = '${one.maya.creatorId}'`);
    await expect(check()).rejects.toThrow('1 comparisons went wrong');
    expect(shop.logged.at(-1)).toContain(one.maya.creatorId);
    expect(await caseOf(other.maya)).toBeDefined();
    await mend('referral_checks');
    await check();

    await decide(one.maya, 'ask');
    await decide(other.maya, 'ask');
    await breaks('account_notices', `NEW.creator_id = '${one.leo.creatorId}'`);
    await expect(follow()).rejects.toThrow('1 cases went wrong');
    expect(shop.logged.at(-1)).toContain(one.maya.creatorId);
    expect(await mailsTo(one.leo)).toEqual([]);
    expect(await mailsTo(other.leo)).toHaveLength(1);
    await mend('account_notices');
    await follow();
    expect(await mailsTo(one.leo)).toHaveLength(1);
  });
});
