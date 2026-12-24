import {
  addNotifySignup,
  confirmNotifySignup,
  migrate,
  recipientState,
  unsubscribeAddress,
  type Alert,
  type Alerter,
  type TransactionalQueue,
} from '@sp/db';
import {
  generateKeyEntry,
  newNotifyTokenHash,
  notifyTokenHash,
  parseKeyring,
  readUnsubscribeToken,
  uuidv7,
} from '@sp/domain';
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

/** The email of a notify-me sign-up (plan 9.5), from the queued row to the list, as the app role. */
describe('the notify-me confirmation email (plan 9.5)', () => {
  const db = useTestDatabase();
  const oldKey = generateKeyEntry(1);
  const sealing = parseKeyring(oldKey, { min: 32, max: 32 }, 'SEALING_KEYS');
  let app: postgres.Sql;
  let transport: MemoryTransport;
  let alerts: Alert[];
  const queue: TransactionalQueue = { send: async () => 'job' };

  const deps = (over: Partial<SendDeps> = {}): SendDeps => ({
    sql: app,
    mailer: createMailer({
      transport,
      senders,
      company,
      recipient: (email) => recipientState(app, email),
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
    ...over,
  });

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  }, DATABASE_HOOK_TIMEOUT_MS);
  beforeEach(() => {
    transport = memoryTransport();
    alerts = [];
  });
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });

  /** Signs an address up for the horror game and returns its queued message's ID. */
  async function signUp(email: string): Promise<string> {
    const id = uuidv7();
    const outcome = await addNotifySignup(app, queue, {
      id,
      gameSlug: 'horror',
      email,
      codeId: null,
      confirmTokenHash: newNotifyTokenHash(sealing, id),
      uncounted: null,
      consentVersion: 1,
      ip: null,
      requestId: 'request-1',
      now: new Date(),
    });
    expect(outcome).toBe('added');
    const [message] = await db.sql<{ id: string }[]>`
      SELECT id FROM messages WHERE notify_signup_id = ${id}
    `;
    return message?.id ?? '';
  }
  const links = (text: string | undefined, path: string) =>
    [...(text ?? '').matchAll(/https:\/\/\S+/g)]
      .map(([url]) => new URL(url))
      .filter((url) => url.pathname === path)
      .map((url) => url.searchParams.get('t'));

  it('asks to confirm with a link that puts the address on the list', async () => {
    const id = await signUp('Viewer+Launch@example.test');
    expect(await sendQueuedMessage(deps(), id)).toMatchObject({ status: 'sent' });
    const [sent] = transport.sent;
    expect(sent).toMatchObject({
      from: senders.transactional,
      to: 'viewer+launch@example.test',
      subject: 'Confirm you want to hear when Horror game launches',
      headers: {},
    });
    expect(sent?.text).toContain('from viewer+launch@example.test.');

    // Its footer can end it without confirming first (plan 9.5).
    const [unsubscribe] = links(sent?.text, '/unsubscribe');
    expect(readUnsubscribeToken(sealing, unsubscribe)).toBe('viewer+launch@example.test');

    // The database holds only a hash of the token the email carries.
    const [token] = links(sent?.text, '/notify/confirm');
    const stored = await db.sql`SELECT * FROM notify_signups JOIN messages ON true`;
    expect(JSON.stringify(stored)).not.toContain(token);
    const link = await confirmNotifySignup(app, notifyTokenHash(token) ?? '', new Date());
    expect(link).toMatchObject({ state: 'listed', email: 'viewer+launch@example.test' });
  });

  it('says so instead when the address is on the list already', async () => {
    const id = await signUp('viewer+launch@example.test');
    expect(await sendQueuedMessage(deps(), id)).toMatchObject({ status: 'sent' });
    const [sent] = transport.sent;
    expect(sent?.subject).toBe("You're on the list for Horror game");
    expect(links(sent?.text, '/notify/confirm')).toEqual([]);
    expect(links(sent?.html, '/notify/confirm')).toEqual([]);
  });

  it('still goes to somebody who had unsubscribed and now asks', async () => {
    await unsubscribeAddress(app, 'viewer+launch@example.test', {
      source: 'unsubscribe_link',
      now: new Date(),
    });
    const id = await signUp('viewer+launch@example.test');
    expect(await sendQueuedMessage(deps(), id)).toMatchObject({ status: 'sent' });
    // Unsubscribing took them off the list, so there is something to confirm again.
    expect(links(transport.sent[0]?.text, '/notify/confirm')).toHaveLength(1);
  });

  it('never goes to an address that bounced', async () => {
    await db.sql`
      INSERT INTO suppressions (email_normalized, reason, source)
      VALUES ('bounced@example.test', 'bounce', 'resend')
    `;
    const id = await signUp('bounced@example.test');
    expect(await sendQueuedMessage(deps(), id)).toEqual({ status: 'cancelled', reason: 'bounce' });
    expect(transport.sent).toEqual([]);
  });

  it('works through a change of the sealing key, and is refused once the old key is gone', async () => {
    const newKey = generateKeyEntry(2);
    const both = parseKeyring(`${newKey},${oldKey}`, { min: 32, max: 32 }, 'SEALING_KEYS');
    const id = await signUp('rotated@example.test');
    expect(await sendQueuedMessage(deps({ sealing: both }), id)).toMatchObject({ status: 'sent' });
    const [token] = links(transport.sent[0]?.text, '/notify/confirm');
    expect(await confirmNotifySignup(app, notifyTokenHash(token) ?? '', new Date())).toMatchObject({
      state: 'listed',
    });

    const late = await signUp('gone@example.test');
    const only = parseKeyring(newKey, { min: 32, max: 32 }, 'SEALING_KEYS');
    expect(await sendQueuedMessage(deps({ sealing: only }), late)).toMatchObject({
      status: 'refused',
      detail: expect.stringContaining('key'),
    });
    expect(alerts).toHaveLength(1);
    expect(JSON.stringify(alerts)).not.toContain('gone@example.test');
  });
});
