import {
  approveBatch,
  createAlerter,
  exportAgain,
  issueConsoleInvite,
  markPayoutFailed,
  markPayoutsPaid,
  migrate,
  payoutBatch,
  payoutBatches,
  saveCreatorMailChoice,
  setSwitch,
  takeBankFile,
  type Incident,
} from '@sp/db';
import { books, seedPayee, type Streamer } from '@sp/db/test-books';
import { createLogger, generateKeyEntry, parseKeyring } from '@sp/domain';
import { payoutFailedNotice } from '@sp/emails';
import { createMailer, memoryTransport } from '@sp/integrations';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { JobContext, JobDefinition } from './jobs';
import { sendQueuedMessage } from './messages';
import { payoutDraftJob, payoutExportJob, payoutWatchJob } from './payouts';
import { MESSAGE_TEMPLATES } from './templates';

const ORIGIN = 'https://streamerpay.example';
const MONDAY = new Date('2027-03-01T06:00:00Z');
const HOUR = 3_600_000;
const company = {
  legalName: 'StreamerPay Games AB',
  postalAddress: 'Storgatan 1, 111 22 Stockholm, Sweden',
};
const keyring = (name: string) => parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, name);
const sealing = keyring('SEALING_KEYS');
const accounts = keyring('PAYOUT_HASH_KEYS');

describe('the payout jobs (plan 7.2)', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  let founderId = '';
  let now = MONDAY;
  const clock = () => now;
  let told: Incident[] = [];
  /** What the jobs and the founders queued, in order. */
  let queued: [name: string, payload: { batchId?: string; messageId?: string }][] = [];
  const queue = {
    send: async (name: string, { payload }: { payload: object }) => {
      queued.push([name, payload]);
      return 'job';
    },
  };
  const inbox = memoryTransport();
  const mailer = createMailer({
    transport: inbox,
    senders: {
      transactional: 'StreamerPay <pay@mail.streamerpay.example>',
      lead: 'x <x@x.example>',
    },
    company,
    recipient: async () => ({ suppression: null, preferences: {} }),
  });
  const { streamer, enoughSales, checked } = books(() => db.sql, MONDAY);
  const deps = () => ({
    ...{ sql: app, queue, sealing, accounts, origin: ORIGIN, clock },
    alerter: createAlerter(app, async (incident) => void told.push(incident), { clock }),
  });
  const run = <P>(job: JobDefinition<P>, payload: P) =>
    job.handler(payload, {
      ...{ requestId: 'schedule.test', jobId: 'job', retryCount: 0 },
      log: createLogger({ level: 'silent' }),
      signal: new AbortController().signal,
    } as JobContext);
  const draft = () => run(payoutDraftJob(deps()), {});
  const watch = () => run(payoutWatchJob(deps()), {});
  const payee = async (cents = 1000n): Promise<Streamer> => {
    const by = await streamer();
    await enoughSales(by, cents);
    await seedPayee(db.sql, { sealing, accounts }, by.creatorId);
    return by;
  };
  const latest = async () => {
    const [newest] = await payoutBatches(app);
    const batch = newest && (await payoutBatch(app, newest.id, now));
    if (!batch) throw new Error('there is no batch');
    return batch;
  };
  const approved = async () => {
    await draft();
    const { id: batchId, digest } = await latest();
    const input = { batchId, digest, founderId, requestId: 'r', now };
    expect(await approveBatch(app, queue, input)).toBe('approved');
    return batchId;
  };
  /** As the worker takes it from its queue. */
  const handOver = async () => {
    const [name, payload] = queued.shift() ?? ['', {}];
    expect(name).toBe('payout-export');
    await run(payoutExportJob(deps()), { batchId: payload.batchId ?? '' });
  };
  const context = () => ({ queue, actor: `founder:${founderId}`, requestId: 'r', now });
  /** A founder takes the bank file along. */
  const take = async (batchId: string) => {
    const { fileTakenAt } = await latest();
    const input = { batchId, founderId, seen: { fileTakenAt }, now };
    const file = await takeBankFile(app, sealing, input);
    if (typeof file === 'string' || !('content' in file)) throw new Error(JSON.stringify(file));
    return file.content;
  };

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    founderId = (await issueConsoleInvite(db.sql, { email: 'ada@example.test', now })).userId;
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await app?.end({ timeout: 5 });
  });
  // Batches are of the whole company, so each test begins without any, and with nobody to pay.
  beforeEach(async () => {
    now = MONDAY;
    [told, queued] = [[], []];
    inbox.clear();
    await db.sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`
        TRUNCATE payout_items, payouts, payout_batches, payout_files, payout_profiles, messages,
          alert_incidents CASCADE
      `;
      await tx`UPDATE creators SET first_payout_at = NULL`;
    });
  });

  it('drafts the batch on working days, once a month, and not while the switch is off', async () => {
    const job = payoutDraftJob(deps());
    expect(job.cron).toBe('0 6-18 * * 1-5');
    await payee();
    await setSwitch(app, 'payout_drafting', false, { founderId, reason: 'a wrong figure', now });
    await draft();
    expect(await payoutBatches(app)).toEqual([]);

    // The next hour after it is on again.
    await setSwitch(app, 'payout_drafting', true, { founderId, reason: 'put right', now });
    now = new Date(MONDAY.getTime() + HOUR);
    await draft();
    await draft();
    const batches = await payoutBatches(app);
    expect(batches).toMatchObject([{ period: '2027-03-01', status: 'draft', payouts: 1 }]);
    expect(batches[0]?.totalCents).toBe(3000n);
  });

  describe('before it drafts, it compares inviters with whom they invited (AT-24, Terms 36.21)', () => {
    /** Somebody who sold as much as who invited them, and what a check said of the two long ago. */
    const invites = async (inviter: Streamer) => {
      const recruit = await streamer(inviter);
      await enoughSales(recruit, 1000n);
      await checked(recruit, 'passed', { at: new Date(MONDAY.getTime() - 30 * 24 * HOUR) });
      return recruit;
    };
    const paid = async (by: Streamer) =>
      (await latest()).payouts.find(({ creatorId }) => creatorId === by.creatorId)?.amountCents;

    it('so that no share is paid on an old answer', async () => {
      const [leo, sam] = [await payee(), await payee()];
      const [maya, kim] = [await invites(leo), await invites(sam)];
      // One account with who invited them, as everybody here has it, and one of their own.
      await seedPayee(db.sql, { sealing, accounts }, maya.creatorId);
      await seedPayee(db.sql, { sealing, accounts }, kim.creatorId, {
        ...{ bank: { kind: 'iban', iban: 'DE89370400440532013000' }, name: 'Kim Berg' },
      });
      await draft();
      expect([await paid(leo), await paid(maya)]).toEqual([3000n, 3000n]);
      expect([await paid(sam), await paid(kim)]).toEqual([3015n, 3000n]);
    });

    it('and drafts nothing while one of the answers is not to be had', async () => {
      const maya = await invites(await payee());
      await seedPayee(db.sql, { sealing, accounts }, maya.creatorId);
      await db.sql.unsafe(`
        CREATE FUNCTION fails() RETURNS trigger LANGUAGE plpgsql AS
          $$ BEGIN RAISE EXCEPTION 'no'; END $$;
        CREATE TRIGGER fails BEFORE INSERT ON referral_checks
          FOR EACH ROW EXECUTE FUNCTION fails();
      `);
      await expect(draft()).rejects.toThrow('no batch without every referral check');
      expect(await payoutBatches(app)).toEqual([]);
      await db.sql.unsafe('DROP TRIGGER fails ON referral_checks; DROP FUNCTION fails();');
      now = new Date(MONDAY.getTime() + HOUR);
      await draft();
      expect(await payoutBatches(app)).toMatchObject([{ payouts: 2 }]);
    });

    it('but not again once the month has its batch', async () => {
      const maya = await invites(await payee());
      await draft();
      await seedPayee(db.sql, { sealing, accounts }, maya.creatorId);
      now = new Date(MONDAY.getTime() + HOUR);
      await draft();
      const checks = await db.sql`
        SELECT 1 FROM referral_checks WHERE referred_creator_id = ${maya.creatorId}
      `;
      expect(checks).toHaveLength(1);
    });
  });

  it('hands an approved batch over, and says on the batch why it could not', async () => {
    const by = await payee();
    const batchId = await approved();
    await handOver();
    expect(await latest()).toMatchObject({ status: 'exported', provider: 'bank_file' });
    const content = await take(batchId);
    expect(content).toContain('Maya Lind');
    expect(content).toContain('USD 30.00');

    // Under a key we do not have any more, the details cannot be opened: no try after it could.
    await db.sql`UPDATE payout_profiles SET key_version = 9 WHERE creator_id = ${by.creatorId}`;
    const { fileTakenAt } = await latest();
    const again = { batchId, founderId, seen: { fileTakenAt }, requestId: 'r', now };
    expect(await exportAgain(app, queue, again)).toBe('queued');
    await handOver();
    const [handle] = await db.sql`SELECT handle FROM creators WHERE id = ${by.creatorId}`;
    expect((await latest()).exportError).toBe(
      `The bank details of ${handle?.handle} can’t be opened.`,
    );
    await watch();
    expect(told.map(({ title }) => title)).toEqual([
      'The bank file of payout batch 2027-03 could not be made again',
    ]);
  });

  // The queue runs a job again that it did not hear the end of, and an earlier try can come last.
  it('makes no second bank file when the queue runs the job again', async () => {
    await payee();
    const batchId = await approved();
    const [job] = queued;
    await handOver();
    await take(batchId);
    if (job) queued.push(job);
    await handOver();
    expect(await latest()).toMatchObject({
      status: 'exported',
      fileUntil: null,
      exportError: null,
    });
    expect(await db.sql`SELECT 1 FROM payout_files`).toHaveLength(0);
  });

  it('tells the founders what waits, once, and deletes a file nobody fetched', async () => {
    await payee();
    await draft();
    await watch();
    await watch();
    expect(told.map(({ key, notifiedAt }) => [key, notifiedAt])).toEqual([
      ['payout_draft:2027-03', null],
    ]);

    const { id: batchId, digest } = await latest();
    await approveBatch(app, queue, { batchId, digest, founderId, requestId: 'r', now });
    await handOver();
    await take(batchId);
    const { fileTakenAt } = await latest();
    await exportAgain(app, queue, {
      ...{ batchId, founderId, seen: { fileTakenAt }, requestId: 'r', now },
    });
    await handOver();
    await watch();
    const open = () => db.sql`SELECT key FROM alert_incidents WHERE cleared_at IS NULL`;
    expect(await open()).toEqual([]);
    expect(await db.sql`SELECT count(*)::int AS files FROM payout_files`).toEqual([{ files: 1 }]);
    now = new Date(MONDAY.getTime() + HOUR);
    await watch();
    expect(await db.sql`SELECT count(*)::int AS files FROM payout_files`).toEqual([{ files: 0 }]);

    // Nobody marked it: the bank has not confirmed it after a week, and its last day comes near.
    now = new Date(MONDAY.getTime() + 9 * 24 * HOUR);
    await watch();
    expect((await open()).map(({ key }) => key).sort()).toEqual([
      'payout_late:2027-03',
      'payout_unconfirmed:2027-03',
    ]);
    const { payouts } = await latest();
    await markPayoutsPaid(app, context(), {
      ...{ batchId, payoutId: null, reference: 'SP-0031' },
      seen: { transfers: payouts.length, cents: 3000n },
    });
    await watch();
    expect(await open()).toEqual([]);
  });

  describe('the email about a payout that was sent', () => {
    const send = (messageId: string) =>
      sendQueuedMessage(
        {
          ...{ sql: app, mailer, templates: MESSAGE_TEMPLATES, company, origin: ORIGIN, sealing },
          ...{ ourHosts: ['streamerpay.example'], alerter: deps().alerter, clock },
        },
        messageId,
        0,
      );
    const markPaid = async (batchId: string, cents = 3000n) => {
      const seen = { transfers: 1, cents };
      const input = { batchId, payoutId: null, reference: 'SP-0031', seen };
      expect(await markPayoutsPaid(app, context(), input)).toBe('marked');
      const [name, { messageId = '' }] = queued.shift() ?? ['', {}];
      expect(name).toBe('message-send');
      return messageId;
    };

    it('says how much, what it is made of and the bank’s reference', async () => {
      const by = await payee();
      const batchId = await approved();
      await handOver();
      await take(batchId);
      const first = await send(await markPaid(batchId));
      expect(first.status).toBe('sent');
      const mail = inbox.sent.at(-1);
      expect(mail).toMatchObject({ subject: 'Paid $30.00' });
      expect(mail?.text).toContain('Commission, 3 sales');
      expect(mail?.text).toContain('SP-0031');
      expect(mail?.text).toContain('Your March payout is on its way to your bank.');
      // Which account it went to, by its end and no more.
      expect(mail?.text).toContain('to •••• 7466');
      expect(mail?.text).not.toContain('57466');
      expect(mail?.text).not.toContain('invite');

      // T49 has the first payout ask for an invite, and not every month's.
      await db.sql`UPDATE creators SET invite_unlocked_at = ${now} WHERE id = ${by.creatorId}`;
      now = new Date('2027-04-01T06:00:00Z');
      await enoughSales(by, 2000n);
      const next = await approved();
      await handOver();
      await take(next);
      await send(await markPaid(next, 6000n));
      expect(inbox.sent.at(-1)?.text).not.toContain('/join?ref=');
    });

    it('asks for an invite with the first payout that arrives, of those who want tips', async () => {
      const [maya, erik, sam] = [await payee(), await payee(), await payee()];
      await db.sql`UPDATE creators SET invite_unlocked_at = ${now}`;
      await saveCreatorMailChoice(app, erik.creatorId, 'nudges', false, now);
      await db.sql`
        UPDATE creators SET paused_until = ${new Date(now.getTime() + 24 * HOUR)}
        WHERE id = ${sam.creatorId}
      `;
      const batchId = await approved();
      await handOver();
      await take(batchId);
      const input = { batchId, payoutId: null, reference: 'SP-0031' };
      const seen = { transfers: 3, cents: 9000n };
      expect(await markPayoutsPaid(app, context(), { ...input, seen })).toBe('marked');
      for (const [, { messageId = '' }] of queued) {
        expect((await send(messageId)).status).toBe('sent');
      }
      const asking = inbox.sent.filter(({ text }) => text.includes('/join?ref='));
      expect(inbox.sent).toHaveLength(3);
      expect(asking).toHaveLength(1);
      expect(asking[0]?.text).toContain('we pay you 5% of that sale after sales tax and card fees');
      expect(asking[0]?.text).toContain(`${ORIGIN}/join?ref=${maya.code}`);
      expect(asking[0]?.text).toContain('That does not reduce what you get');
    });

    it('does not go once the money has come back', async () => {
      await payee();
      const batchId = await approved();
      await handOver();
      await take(batchId);
      const messageId = await markPaid(batchId);
      const [payout] = (await latest()).payouts;
      const marked = await markPayoutFailed(app, context(), {
        ...{ payoutId: payout?.id ?? '', failure: 'returned', reason: 'Account closed.' },
        ...{ newDetails: true, feeCents: 0n },
        seen: { status: 'paid', leftAt: payout?.leftAt ?? null },
        notice: (of) => payoutFailedNotice({ ...of, origin: ORIGIN }),
      });
      expect(marked).toBe('marked');
      expect((await send(messageId)).status).toBe('cancelled');
      expect(inbox.sent).toEqual([]);
    });
  });
});
