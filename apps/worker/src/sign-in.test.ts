import { SIGN_IN_CODE_SECONDS } from '@sp/config';
import {
  addSignInCode,
  migrate,
  readSentCode,
  recipientState,
  redeemSignInCode,
  type Alert,
  type Alerter,
  type TransactionalQueue,
} from '@sp/db';
import {
  generateKeyEntry,
  isSignInCode,
  newSignInCodeHash,
  parseKeyring,
  uuidv7,
} from '@sp/domain';
import { createMailer, memoryTransport, type MemoryTransport } from '@sp/integrations';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { sendQueuedMessage, type SendDeps } from './messages';
import { MESSAGE_TEMPLATES } from './templates';

const company = {
  legalName: 'StreamerPay Games AB',
  postalAddress: 'Storgatan 1, 111 22 Stockholm, Sweden',
};
const senders = {
  transactional: 'StreamerPay <hello@mail.streamerpay.example>',
  lead: 'StreamerPay <hello@news.streamerpay.example>',
};
const ASKED = new Date('2027-03-01T18:00:00.000Z');
const later = (seconds: number) => new Date(ASKED.getTime() + seconds * 1000);

/** The email with a sign-in code (plan 6.1 step 2), from the queued row to signing in, as the app role. */
describe('the sign-in code email (plan 6.1, design 10.2)', () => {
  const db = useTestDatabase();
  const oldKey = generateKeyEntry(1);
  const sealing = parseKeyring(oldKey, { min: 32, max: 32 }, 'SEALING_KEYS');
  let app: postgres.Sql;
  let transport: MemoryTransport;
  let alerts: Alert[];
  const queue: TransactionalQueue = { send: async () => 'job' };

  const deps = (at: Date, over: Partial<SendDeps> = {}): SendDeps => ({
    sql: app,
    mailer: createMailer({
      transport,
      senders,
      company,
      recipient: (email) => recipientState(app, email),
    }),
    templates: MESSAGE_TEMPLATES,
    company,
    origin: 'https://streamerpay.example',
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
    clock: () => at,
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

  /** Somebody asks for a code: its ID, and the ID of the email that brings it. */
  async function ask(email: string): Promise<{ id: string; messageId: string }> {
    const id = uuidv7();
    await addSignInCode(app, queue, {
      id,
      email,
      codeHash: newSignInCodeHash(sealing, id),
      requestId: 'request-1',
      now: ASKED,
    });
    const [message] = await db.sql<{ id: string }[]>`
      SELECT id FROM messages WHERE sign_in_code_id = ${id}
    `;
    return { id, messageId: message?.id ?? '' };
  }
  const codeIn = (text: string | undefined) => /\b\d{6}\b/.exec(text ?? '')?.[0] ?? '';

  it('brings a code that signs its reader in', async () => {
    const { id, messageId } = await ask('Buyer@Example.test');
    expect(await sendQueuedMessage(deps(later(4)), messageId)).toMatchObject({ status: 'sent' });
    const [sent] = transport.sent;
    expect(sent).toMatchObject({
      from: senders.transactional,
      to: 'buyer@example.test',
      subject: 'Your StreamerPay sign-in code',
      headers: {},
    });
    expect(sent?.text).toContain("Here's your code for signing in to StreamerPay.");
    const code = codeIn(sent?.text);
    expect(sent?.html).toContain(code);
    // Nowhere else: not in the subject, and not in the database.
    expect(sent?.subject).not.toContain(code);
    const stored = await db.sql`SELECT c.*, m.* FROM sign_in_codes c JOIN messages m ON true`;
    expect(JSON.stringify(stored)).not.toMatch(new RegExp(`\\b${code}\\b`));

    const isCode = (codeHash: string) => isSignInCode(sealing, { id, codeHash }, code);
    expect(await redeemSignInCode(app, { id, isCode, now: later(120) })).toMatchObject({
      status: 'signed_in',
      newAccount: true,
    });
  });

  it('says the same on a second try, even when its code was used in between', async () => {
    const { id, messageId } = await ask('lost@example.test');
    // Resend took the first try, and its answer never came.
    const lost = memoryTransport();
    const failing = createMailer({
      transport: {
        ...lost,
        send: async (message) => {
          await lost.send(message);
          throw new Error('connection reset');
        },
      },
      senders,
      company,
      recipient: (email) => recipientState(app, email),
    });
    await expect(sendQueuedMessage(deps(later(1), { mailer: failing }), messageId)).rejects.toThrow(
      'connection reset',
    );
    const code = codeIn(lost.sent[0]?.text);
    const isCode = (codeHash: string) => isSignInCode(sealing, { id, codeHash }, code);
    expect((await redeemSignInCode(app, { id, isCode, now: later(20) })).status).toBe('signed_in');
    expect(await sendQueuedMessage(deps(later(31)), messageId, 1)).toMatchObject({
      status: 'sent',
    });
    expect(transport.sent[0]).toEqual(lost.sent[0]);
    expect(alerts).toEqual([]);
  });

  it('counts the ten minutes from when it went', async () => {
    const { id, messageId } = await ask('waits@example.test');
    await sendQueuedMessage(deps(later(300)), messageId);
    const live = async (seconds: number) =>
      (await readSentCode(app, id, later(300 + seconds)))?.live;
    expect(await live(SIGN_IN_CODE_SECONDS - 1)).toBe(true);
    expect(await live(SIGN_IN_CODE_SECONDS)).toBe(false);
  });

  it('is not sent once it is of no use, and the founders hear that sign-in mail is late', async () => {
    const { messageId } = await ask('late@example.test');
    expect(await sendQueuedMessage(deps(later(SIGN_IN_CODE_SECONDS)), messageId)).toMatchObject({
      status: 'refused',
      detail: expect.stringContaining('600 seconds'),
    });
    expect(transport.sent).toEqual([]);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.title).toContain('sign-in-code');
    expect(JSON.stringify(alerts)).not.toContain('late@example.test');

    const inTime = await ask('late@example.test');
    expect(
      await sendQueuedMessage(deps(later(SIGN_IN_CODE_SECONDS - 1)), inTime.messageId),
    ).toMatchObject({ status: 'sent' });
  });

  it('never goes to an address that bounced or marked us as spam', async () => {
    await db.sql`
      INSERT INTO suppressions (email_normalized, reason, source)
      VALUES ('bounced@example.test', 'bounce', 'resend'),
             ('annoyed@example.test', 'complaint', 'resend')
    `;
    for (const [email, reason] of [
      ['bounced@example.test', 'bounce'],
      ['annoyed@example.test', 'complaint'],
    ] as const) {
      const { messageId } = await ask(email);
      expect(await sendQueuedMessage(deps(later(1)), messageId)).toEqual({
        status: 'cancelled',
        reason,
      });
    }
    expect(transport.sent).toEqual([]);
    expect(alerts).toEqual([]);
  });

  it('works through a change of the sealing key, and is refused once the old key is gone', async () => {
    const newKey = generateKeyEntry(2);
    const both = parseKeyring(`${newKey},${oldKey}`, { min: 32, max: 32 }, 'SEALING_KEYS');
    const { id, messageId } = await ask('rotated@example.test');
    await sendQueuedMessage(deps(later(1), { sealing: both }), messageId);
    const code = codeIn(transport.sent[0]?.text);
    const { codeHash = '' } = (await readSentCode(app, id, later(1))) ?? {};
    expect(isSignInCode(both, { id, codeHash }, code)).toBe(true);

    const late = await ask('gone@example.test');
    const only = parseKeyring(newKey, { min: 32, max: 32 }, 'SEALING_KEYS');
    expect(
      await sendQueuedMessage(deps(later(1), { sealing: only }), late.messageId),
    ).toMatchObject({ status: 'refused', detail: expect.stringContaining('key') });
    expect(alerts).toHaveLength(1);
  });
});
