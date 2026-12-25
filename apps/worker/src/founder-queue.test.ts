import { randomUUID } from 'node:crypto';

import { REFUND_REVIEW_DAYS } from '@sp/config';
import {
  createAlerter,
  decideQueueItem,
  founderAlertRecipients,
  issueConsoleInvite,
  migrate,
  openQueueItem,
  type QueueEvidence,
} from '@sp/db';
import { createLogger } from '@sp/domain';
import {
  alertEmailNotifier,
  createMailer,
  EmailTransportError,
  founderDigestSender,
  memoryTransport,
  type EmailTransport,
} from '@sp/integrations';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  accountCasesJob,
  founderDigestJob,
  queueRulesJob,
  replyChecksJob,
  runFounderDigest,
  runUrgentQueue,
  urgentQueueJob,
} from './founder-queue';
import type { JobContext } from './jobs';

const ORIGIN = 'https://streamerpay.example';
const company = {
  legalName: 'StreamerPay Games AB',
  postalAddress: 'Storgatan 1, 111 22 Stockholm, Sweden',
};

describe('what the founder queue does by itself (plan 14.2, P36)', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  let ada = '';
  /** What the mail does with each message; tests make it fail. */
  let failFor: (to: string) => Error | null = () => null;
  const inbox = memoryTransport();
  const transport: EmailTransport = {
    send: async (message) => {
      const failure = failFor(message.to);
      if (failure) throw failure;
      return inbox.send(message);
    },
  };
  const mailer = createMailer({
    transport,
    senders: {
      transactional: 'StreamerPay <alerts@mail.streamerpay.example>',
      lead: 'StreamerPay <hello@news.streamerpay.example>',
    },
    company,
    recipient: async () => ({ suppression: null, preferences: {} }),
  });
  let now = new Date('2027-03-01T06:00:00Z');
  const clock = () => now;
  const lines: string[] = [];
  const context = {
    log: createLogger({ level: 'info' }, { write: (line: string) => lines.push(line) }),
  } as unknown as JobContext;
  let read = 0;
  /** The mail since the last look. */
  const newMail = () => {
    const mail = inbox.sent.slice(read);
    read = inbox.sent.length;
    return mail;
  };
  const sent = () => newMail().map((m) => `${m.to}: ${m.subject}`);

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      max: 3,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    ({ userId: ada } = await issueConsoleInvite(db.sql, { email: 'ada@example.test', now }));
    await issueConsoleInvite(db.sql, { email: 'bo@example.test', now });
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });
  beforeEach(() => {
    failFor = () => null;
    newMail();
    lines.length = 0;
  });

  const openReply = (evidence: Partial<QueueEvidence['reply']>) =>
    openQueueItem(app, {
      kind: 'reply',
      subject: `inbound_reply:${randomUUID()}`,
      evidence: { why: 'They mention a lawyer', category: 'other', topics: [], ...evidence },
      now,
    });

  /** A paid order whose buyer asks for a refund on the review path, and its queue item. */
  const openRefund = async (name: string) => {
    const [request] = await db.sql<{ id: string; order_id: string }[]>`
      WITH buyer AS (
        INSERT INTO users (email, email_normalized)
        VALUES (${`${name}@buyer.test`}, ${`${name}@buyer.test`}) RETURNING id
      ), bought AS (
        INSERT INTO orders (buyer_user_id, game_id, status, list_price_cents, price_cents, snapshot,
          tax_cents, total_cents, fee_cents, n_cents, attribution, paid_at)
        SELECT buyer.id, games.id, 'paid', 2999, 2999, '{}', 0, 2999, 159, 2840, 'no_code', ${now}
        FROM buyer, games WHERE games.slug = 'horror' RETURNING id
      )
      INSERT INTO refunds (order_id, amount_cents, path) SELECT id, 2999, 'review' FROM bought
      RETURNING id, order_id
    `;
    return openQueueItem(app, {
      kind: 'review_refund',
      subject: `refund:${request?.id ?? ''}`,
      evidence: {
        order_id: request?.order_id ?? '',
        game: 'Horror',
        amount_cents: 2999,
        paid_at: now.toISOString(),
        path: 'not_working',
        minutes_played: null,
        earlier_refunds: 0,
        flagged: false,
        message: 'A private sentence',
        attached: [],
      },
      now,
    });
  };
  const REVIEW_MS = REFUND_REVIEW_DAYS * 24 * 3600 * 1000;

  it('decides what is past its deadline, and logs which items without their evidence', async () => {
    const job = queueRulesJob(app, clock);
    expect(job).toMatchObject({ name: 'founder-queue-rules', cron: '* * * * *', retryLimit: 0 });
    const { id } = await openRefund('deadline');
    await job.handler({} as never, context);
    expect(lines).toEqual([]);

    now = new Date(now.getTime() + REVIEW_MS);
    await job.handler({} as never, context);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({
      msg: 'queue items decided by their rule',
      decided: [{ id, kind: 'review_refund', decision: 'approve' }],
    });
    expect(lines[0]).not.toContain('private sentence');
    const [row] = await app`SELECT status, resolution FROM founder_queue_items WHERE id = ${id}`;
    expect(row).toEqual({ status: 'defaulted', resolution: 'approve' });
    await job.handler({} as never, context);
    expect(lines).toHaveLength(1);
  });

  it('fails the run for an item it cannot decide, once the others are decided', async () => {
    const stuck = await openRefund('stuck');
    const other = await openRefund('other');
    await db.sql.unsafe(`
      CREATE FUNCTION stuck_item() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN RAISE EXCEPTION 'stuck'; END $$;
      CREATE TRIGGER stuck_item BEFORE UPDATE ON founder_queue_items
        FOR EACH ROW WHEN (OLD.id = '${stuck.id}') EXECUTE FUNCTION stuck_item();
    `);
    now = new Date(now.getTime() + REVIEW_MS);
    const job = queueRulesJob(app, clock);
    await expect(job.handler({} as never, context)).rejects.toThrow(/could not be decided/);
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({ decided: [{ id: other.id }] });
    // Tried again the next minute.
    await db.sql.unsafe(`
      DROP TRIGGER stuck_item ON founder_queue_items;
      DROP FUNCTION stuck_item();
    `);
    await job.handler({} as never, context);
    expect(JSON.parse(lines[1] ?? '')).toMatchObject({ decided: [{ id: stuck.id }] });
  });

  describe('legal and press replies (P36 part 3)', () => {
    const alerter = () =>
      createAlerter(
        app,
        alertEmailNotifier({ mailer, company, recipients: () => founderAlertRecipients(app) }),
        { clock },
      );
    const deps = () => ({ sql: app, alerter: alerter(), origin: ORIGIN });

    it('reach every founder at once, with a link and nothing of what was written', async () => {
      const { id } = await openReply({ topics: ['legal'], why: 'Threatens to sue' });
      await openReply({ topics: ['tax'] });
      const job = urgentQueueJob(deps());
      expect(job).toMatchObject({ cron: '* * * * *', retryLimit: 0 });
      await job.handler({} as never, context);
      const mail = newMail();
      expect(mail.map((m) => `${m.to}: ${m.subject}`)).toEqual([
        'ada@example.test: Alert: Legal reply in the founder queue',
        'bo@example.test: Alert: Legal reply in the founder queue',
      ]);
      expect(mail[0]?.text).toContain(`${ORIGIN}/console/queue/${id}`);
      expect(mail[0]?.html).not.toContain('Threatens to sue');
      expect(JSON.parse(lines[0] ?? '')).toMatchObject({ items: [id] });

      // Told once, however long it waits.
      await job.handler({} as never, context);
      expect(sent()).toEqual([]);

      // Decided: the incident closes, and the next urgent reply is a new one.
      await decideQueueItem(app, id, { founderId: ada, decision: 'done', now });
      await job.handler({} as never, context);
      expect(await alerter().open(['queue_urgent:'])).toEqual([]);
      await openReply({ topics: ['press'] });
      await job.handler({} as never, context);
      expect(sent()).toEqual([
        'ada@example.test: Alert: Reply from the press in the founder queue',
        'bo@example.test: Alert: Reply from the press in the founder queue',
      ]);
    });

    it('are told again until the mail works, and one failure holds up no other', async () => {
      const first = await openReply({ topics: ['legal'] });
      const second = await openReply({ topics: ['legal'] });
      failFor = () => new EmailTransportError('Resend is down', true, 503);
      await expect(runUrgentQueue(deps())).rejects.toThrow(/could not be told/);
      expect(sent()).toEqual([]);
      failFor = () => null;
      // Two items of one millisecond have no order between them.
      expect((await runUrgentQueue(deps())).sort()).toEqual([first.id, second.id].sort());
      expect(sent()).toHaveLength(4);
    });
  });

  describe('the weekly digest (P36 part 3)', () => {
    const send = founderDigestSender({ mailer, company, origin: ORIGIN });
    const run = (at: string) => {
      now = new Date(at);
      return runFounderDigest({ sql: app, send, clock });
    };

    it('goes to every founder on Monday at 07:00 UTC, once', async () => {
      // Whatever week the founders joined in is not theirs yet.
      await db.sql`UPDATE founders SET added_at = '2027-04-01T00:00:00Z'`;
      expect(await run('2027-04-05T06:59:00Z')).toEqual({
        week: '2027-03-29',
        sent: 0,
        unreachable: 0,
      });
      expect(sent()).toEqual([]);
      expect(await run('2027-04-05T07:00:00Z')).toEqual({
        week: '2027-04-05',
        sent: 2,
        unreachable: 0,
      });
      const subjects = sent();
      expect(subjects.map((line) => line.split(': ')[0])).toEqual([
        'ada@example.test',
        'bo@example.test',
      ]);
      expect(subjects[0]).toMatch(/: \d+ things? to decide$/);
      for (const at of ['2027-04-05T08:00:00Z', '2027-04-11T23:00:00Z']) {
        expect(await run(at)).toMatchObject({ sent: 0, unreachable: 0 });
      }
      expect(sent()).toEqual([]);
      // Next week's goes too, whether or not anything changed.
      expect(await run('2027-04-12T07:00:00Z')).toMatchObject({ sent: 2 });
      expect(sent()).toHaveLength(2);
    });

    it('goes when it can after an outage, and again only to the founder it missed', async () => {
      failFor = (to) =>
        to === 'bo@example.test' ? new EmailTransportError('Resend is down', true, 503) : null;
      await expect(run('2027-04-19T07:00:00Z')).rejects.toThrow(/have not had their digest/);
      expect(sent()).toHaveLength(1);
      failFor = () => null;
      // The worker was down until Wednesday.
      expect(await run('2027-04-21T15:00:00Z')).toEqual({
        week: '2027-04-19',
        sent: 1,
        unreachable: 0,
      });
      expect(sent().map((line) => line.split(': ')[0])).toEqual(['bo@example.test']);
    });

    it('is given up for an address that cannot be reached, and logged without it', async () => {
      failFor = (to) =>
        to === 'bo@example.test' ? new EmailTransportError('refused', false, 422) : null;
      now = new Date('2027-04-26T07:00:00Z');
      const job = founderDigestJob({ sql: app, send, clock });
      expect(job).toMatchObject({ name: 'founder-digest', cron: '0 * * * *' });
      await job.handler({} as never, context);
      expect(JSON.parse(lines[0] ?? '')).toMatchObject({ level: 40, sent: 1, unreachable: 1 });
      expect(lines.join('')).not.toContain('example.test');
      await job.handler({} as never, context);
      expect(sent()).toHaveLength(1);
      expect(lines).toHaveLength(1);
      expect(
        await app`SELECT outcome FROM founder_digests WHERE week = '2027-04-26' ORDER BY outcome`,
      ).toEqual([{ outcome: 'sent' }, { outcome: 'unreachable' }]);
    });
  });

  it('puts a reply that Claude sorted in the queue to be checked, every day at most once (P23)', async () => {
    now = new Date('2027-05-03T05:23:00Z');
    const [reply] = await db.sql<{ id: string }[]>`
      INSERT INTO inbound_replies (sender, provider_message_id, body_encrypted, body_key_version,
        model, classification, received_at, settled_at)
      VALUES ('sam@streams.example', 'test:checked', ${Buffer.alloc(29)}, 1, 'a-model',
        '{"category": "auto_reply"}', ${now}, ${now}) RETURNING id
    `;
    const job = replyChecksJob(app, clock);
    expect(job).toMatchObject({ name: 'reply-checks', cron: '23 5 * * *' });
    await job.handler({} as never, context);
    await job.handler({} as never, context);
    expect(
      await db.sql`SELECT subject FROM founder_queue_items WHERE kind = 'reply_check'`,
    ).toEqual([{ subject: `inbound_reply:${reply?.id ?? ''}` }]);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({ level: 30, opened: 1 });
    expect(lines.join('')).not.toContain('sam@');
  });

  it('puts cases about accounts in the queue every morning, once, before the digest', async () => {
    const [user] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES ('kim@streams.example', 'kim@streams.example')
      RETURNING id
    `;
    const [creator] = await db.sql<{ id: string }[]>`
      INSERT INTO creators (user_id, handle, status) VALUES (${user?.id ?? ''}, 'kim', 'suspended')
      RETURNING id
    `;
    const at = new Date(now.getTime() - 9 * 24 * 3600 * 1000);
    const [found] = await db.sql<{ id: string }[]>`
      INSERT INTO account_cases (creator_id, opened_at, suspended_at, suspended_by, suspended_for,
                                 facts, looked_at)
      VALUES (${creator?.id ?? ''}, ${at}, ${at}, ${ada}, 'fraud', 'Orders with one card.', ${at})
      RETURNING id
    `;
    const job = accountCasesJob(app, clock);
    expect(job).toMatchObject({ name: 'account-cases', cron: '37 5 * * *' });
    lines.length = 0;
    await job.handler({} as never, context);
    await job.handler({} as never, context);
    expect(
      await db.sql`SELECT subject, urgent FROM founder_queue_items WHERE kind = 'account_case'`,
    ).toEqual([{ subject: `account_case:${found?.id ?? ''}`, urgent: false }]);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({ level: 30, accounts: 1, licences: 0 });
    expect(lines.join('')).not.toMatch(/kim|card/);
  });
});
