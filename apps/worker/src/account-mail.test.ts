import {
  announceNews,
  askEmailChange,
  CAME_BACK_TEMPLATE_ID,
  closeAccount,
  confirmEmailChange,
  creatorNotices,
  markMessageSending,
  migrate,
  pauseCreatorMail,
  PAYOUT_DETAILS_TEMPLATE_ID,
  queueMessage,
  recipientState,
  tellAboutNews,
  tellCreator,
  unsubscribeAddress,
  type Alert,
  type Alerter,
  type TransactionalQueue,
} from '@sp/db';
import { seedPayee } from '@sp/db/test-books';
import { generateKeyEntry, parseKeyring, readEmailChangeToken, type NoticeText } from '@sp/domain';
import { addedSignInNotice, warningNotice } from '@sp/emails';
import { createMailer, memoryTransport, type MemoryTransport } from '@sp/integrations';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { sendQueuedMessage, type SendDeps } from './messages';
import { MESSAGE_TEMPLATES } from './templates';

const ORIGIN = 'https://streamerpay.example';
const company = {
  legalName: 'StreamerPay Games AB',
  postalAddress: 'Storgatan 1, 111 22 Stockholm, Sweden',
};
const senders = {
  transactional: 'StreamerPay <hello@mail.streamerpay.example>',
  lead: 'StreamerPay <hello@news.streamerpay.example>',
};

/** What we email a creator about their account, from the queued row to the inbox. */
describe('emails about an account (Creator Terms 26.1 (d), 26.6, 34.6)', () => {
  const db = useTestDatabase();
  const sealing = parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS');
  const NOW = new Date();
  let app: postgres.Sql;
  let n = 0;
  let creatorId = '';
  let userId = '';
  let email = '';
  let transport: MemoryTransport;
  let alerts: Alert[];
  const queue: TransactionalQueue = { send: async () => 'job' };
  const deps = (now: Date): SendDeps => ({
    sql: app,
    mailer: createMailer({
      transport,
      senders,
      company,
      recipient: (address) => recipientState(app, address, now),
    }),
    templates: MESSAGE_TEMPLATES,
    company,
    origin: ORIGIN,
    ourHosts: ['streamerpay.example'],
    sealing,
    alerter: {
      raise: async (alert: Alert) => {
        alerts.push(alert);
        return { opened: true, notified: true } as never;
      },
      clear: async () => false,
      open: async () => [],
    } satisfies Alerter,
    clock: () => now,
  });
  const warning = warningNotice({
    problem: 'Your last video has no ad disclosure. Add #ad to its description.',
    now: NOW,
    origin: ORIGIN,
  });
  /** Tells the creator, and gives the ID of the email. */
  const told = async (notice: NoticeText = warning, key = 'warning:1'): Promise<string> => {
    const { id } = await app.begin((tx) =>
      tellCreator(tx, queue, {
        creatorId,
        notice,
        key,
        requestId: 'req_notice',
        now: NOW,
      }),
    );
    const [row] = await db.sql<{ id: string }[]>`
      SELECT message_id AS id FROM account_notices WHERE id = ${id}
    `;
    return row?.id ?? '';
  };
  const stop = (reason: string) => db.sql`
    INSERT INTO suppressions (email_normalized, reason, source) VALUES (${email}, ${reason}, 'test')
  `;

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });
  beforeEach(async () => {
    n += 1;
    email = `kai${n}@example.test`;
    const [user] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
    `;
    userId = user?.id ?? '';
    const [creator] = await db.sql<{ id: string }[]>`
      INSERT INTO creators (user_id, handle) VALUES (${userId}, ${`kai_${n}`}) RETURNING id
    `;
    creatorId = creator?.id ?? '';
    transport = memoryTransport();
    alerts = [];
  });

  it('sends a notice as it stands on the dashboard, whatever they have turned off', async () => {
    // Paused, unsubscribed, live, suspended, and with a nudge an hour ago: it is none.
    await pauseCreatorMail(app, creatorId, true, NOW);
    await unsubscribeAddress(app, email, { source: 'test', now: NOW });
    await db.sql`UPDATE creators SET status = 'suspended' WHERE id = ${creatorId}`;
    await db.sql`
      INSERT INTO live_status (creator_id, platform, is_live, since)
      VALUES (${creatorId}, 'twitch', true, ${NOW})
    `;
    await app.begin(async (tx) => {
      const nudge = await queueMessage(tx, queue, {
        kind: 'nudge',
        recipient: email,
        creatorId,
        templateId: 'nudge.test',
        idempotencyKey: `nudge:test_${n}`,
        requestId: 'req_nudge',
      });
      await markMessageSending(tx, nudge.id, NOW);
    });

    const id = await told();
    expect(await sendQueuedMessage(deps(NOW), id)).toMatchObject({ status: 'sent' });
    const [sent] = transport.sent;
    expect(sent).toMatchObject({
      from: senders.transactional,
      to: email,
      subject: warning.subject,
      headers: {},
    });
    for (const paragraph of warning.body.split('\n\n')) {
      expect(sent?.text.replace(/\s+/g, ' ')).toContain(paragraph);
    }
    expect(sent?.html).toContain(`href="${ORIGIN}/dashboard/notices"`);
    expect(alerts).toEqual([]);
    // Its 14 days run from here.
    expect(await creatorNotices(app, creatorId, NOW)).toMatchObject([
      { emailedAt: NOW, undelivered: false, startedAt: NOW },
    ]);
  });

  it('goes out also when their account closes before it has, if somebody else could be behind it', async () => {
    const added = addedSignInNotice({ provider: 'google', hadAnother: false, others: ['twitch'] });
    const signIn = await told(added, 'sign_in_add:1');
    // What is over with the account goes with it.
    const over = await told();
    const queued = (kind: 'security_notice' | 'confirm' | 'nudge', templateId: string) =>
      app.begin(async (tx) => {
        const about = { recipient: email, creatorId, requestId: 'req_closing' };
        const idempotencyKey = `closing:${templateId}_${n}`;
        return (await queueMessage(tx, queue, { ...about, kind, templateId, idempotencyKey })).id;
      });
    const cameBack = await queued('security_notice', CAME_BACK_TEMPLATE_ID);
    const details = await queued('confirm', PAYOUT_DETAILS_TEMPLATE_ID);
    const tip = await queued('nudge', 'nudge.test');
    await seedPayee(db.sql, { sealing, accounts: sealing }, creatorId, { checked: false });
    await db.sql`
      UPDATE payout_profiles SET message_id = ${details} WHERE creator_id = ${creatorId}
    `;
    await closeAccount(app, { userId, scope: 'account', now: NOW });
    for (const id of [signIn, cameBack, details]) {
      expect(await sendQueuedMessage(deps(NOW), id)).toMatchObject({ status: 'sent' });
    }
    for (const id of [over, tip]) {
      expect(await sendQueuedMessage(deps(NOW), id)).toEqual({ status: 'missing' });
    }
    expect(transport.sent.map(({ to, subject }) => [to, subject])).toEqual([
      [email, added.subject],
      [email, 'Your StreamerPay account is open again'],
      [email, 'Confirm your bank details'],
    ]);
    expect(alerts).toEqual([]);
  });

  it('sends none to an address that is stopped, and the dashboard knows it', async () => {
    for (const reason of ['bounce', 'complaint', 'manual']) {
      const id = await told();
      await stop(reason);
      expect(await sendQueuedMessage(deps(NOW), id)).toEqual({ status: 'cancelled', reason });
      expect(await creatorNotices(app, creatorId, NOW)).toMatchObject([
        { emailedAt: null, undelivered: true, startedAt: null },
      ]);
      await db.sql`DELETE FROM account_notices`;
      await db.sql`DELETE FROM messages`;
      await db.sql`DELETE FROM suppressions`;
    }
    expect(transport.sent).toEqual([]);
  });

  it('sends news to somebody who is no creator, without a way to a dashboard (M2.42)', async () => {
    const jon = `jon_${n}@example.test`;
    await db.sql`
      INSERT INTO users (email, email_normalized, created_at) VALUES (${jon}, ${jon}, ${new Date(NOW.getTime() - 3_600_000)})
    `;
    await db.sql`INSERT INTO founders (user_id) VALUES (${userId})`;
    const words = {
      subject: `A new policy ${n}`,
      body: `What’s new.\n\nRead it: ${ORIGIN}/privacy`,
    };
    const news = { about: 'privacy', version: `9.${n}`, startsOn: '2099-01-01', words } as const;
    const by = { founderId: userId, reason: 'For the test', now: NOW };
    await announceNews(app, news, by);
    await tellAboutNews(app, queue, { limit: 100, requestId: 'req_news', now: NOW });
    const [message] = await db.sql<
      { id: string }[]
    >`SELECT id FROM messages WHERE recipient = ${jon}`;
    expect(await sendQueuedMessage(deps(NOW), message?.id ?? '')).toMatchObject({ status: 'sent' });
    const sent = transport.sent.at(-1);
    expect(sent).toMatchObject({ to: jon, subject: words.subject, headers: {} });
    expect(sent?.html).toContain(`href="${ORIGIN}/privacy"`);
    expect(sent?.html).not.toContain('/dashboard');
    expect(sent?.text).toContain('reach you even if you’ve unsubscribed');
  });

  it('refuses a message that carries no notice, and tells the founders', async () => {
    const { id } = await app.begin((tx) =>
      queueMessage(tx, queue, {
        kind: 'account_notice',
        recipient: email,
        creatorId,
        templateId: 'account.notice',
        idempotencyKey: `notice:none_${n}`,
        requestId: 'req_notice',
      }),
    );
    expect(await sendQueuedMessage(deps(NOW), id)).toMatchObject({
      status: 'refused',
      detail: 'template account.notice: it carries no notice',
    });
    expect(alerts).toHaveLength(1);
  });

  it('sends the link to a new address there, and the account has it once it is opened', async () => {
    await stop('bounce');
    const fresh = `new${n}@example.test`;
    const asked = await askEmailChange(app, queue, {
      creatorId,
      email: fresh,
      requestId: 'req_change',
      now: NOW,
    });
    expect(asked).toBe('asked');
    const [message] = await db.sql<{ id: string }[]>`
      SELECT id FROM messages WHERE creator_id = ${creatorId}
    `;
    const messageId = message?.id ?? '';
    expect(await sendQueuedMessage(deps(NOW), messageId)).toMatchObject({ status: 'sent' });
    const [sent] = transport.sent;
    expect(sent).toMatchObject({
      from: senders.transactional,
      to: fresh,
      subject: 'Confirm your new email address',
      headers: {},
    });
    expect(sent?.text).toContain(`write to you at ${fresh} from now on`);
    // It may have been typed wrong: it tells a stranger nothing about the account.
    expect(sent?.html).not.toContain(email);
    expect(sent?.html).not.toContain(`kai_${n}`);
    const url = new URL(/https:\/\/\S*settings\/email\S*/.exec(sent?.text ?? '')?.[0] ?? '');
    const named = readEmailChangeToken(sealing, url.searchParams.get('t'));
    expect(named).toBe(messageId);
    expect(await confirmEmailChange(app, { messageId, creatorId, now: NOW })).toBe('done');
    const [user] = await db.sql`SELECT email FROM users WHERE id = ${userId}`;
    expect(user).toEqual({ email: fresh });

    // Our notices go there from now on.
    transport = memoryTransport();
    await sendQueuedMessage(deps(NOW), await told());
    expect(transport.sent.map(({ to }) => to)).toEqual([fresh]);
  });
});
