import { SIGN_IN_CODE_SECONDS, SIGN_IN_CODE_TRIES } from '@sp/config';
import { uuidv7 } from '@sp/domain';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { accountEmail } from './accounts';
import { MESSAGE_SEND_JOB, queueMessage, type TransactionalQueue } from './messages';
import {
  addSignInCode,
  forgetSignInCodes,
  readSentCode,
  redeemSignInCode,
  SIGN_IN_CODE_TEMPLATE_ID,
} from './sign-in-codes';
import { atOnce, seedCreator, useMigratedDatabase } from './test-helpers';

/** Sign-in codes (plan 6.1 step 2, 3.10, P5) on a real database, as the app role. */

const START = new Date('2027-03-01T18:00:00.000Z');
const later = (seconds: number) => new Date(START.getTime() + seconds * 1000);

describe('sign-in codes (plan 6.1 step 2)', () => {
  const db = useMigratedDatabase();
  let app: postgres.Sql;

  const jobs: { name: string; payload: object; priority: number | undefined }[] = [];
  const queue: TransactionalQueue = {
    send: async (name, { payload }, _tx, priority) => {
      jobs.push({ name, payload, priority });
      return 'job';
    },
  };

  beforeAll(() => {
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  });
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });
  beforeEach(async () => {
    jobs.length = 0;
    await db.sql`DELETE FROM sign_in_codes`;
  });

  let made = 0;
  /** A hash like a code's, and different each time. */
  const newHash = () => (made += 1).toString(16).padStart(64, 'c');

  /** Asks for a code and returns its row's ID and hash. */
  async function ask(email: string, now = START): Promise<{ id: string; codeHash: string }> {
    const code = { id: uuidv7(), codeHash: newHash() };
    await addSignInCode(app, queue, { ...code, email, requestId: 'request-1', now });
    return code;
  }
  /** The worker sends the email of a code. */
  const mail = (id: string, at: Date) =>
    app`UPDATE messages SET sent_at = ${at} WHERE sign_in_code_id = ${id}`;
  const right = ({ id, codeHash }: { id: string; codeHash: string }, now = START) =>
    redeemSignInCode(app, { id, isCode: (hash) => hash === codeHash, now });
  const wrong = ({ id }: { id: string }, now = START) =>
    redeemSignInCode(app, { id, isCode: () => false, now });
  const accounts = (normalized: string) => db.sql<{ id: string; email: string }[]>`
    SELECT id, email FROM users WHERE email_normalized = ${normalized} AND deleted_at IS NULL
  `;

  it('stores a code and queues its email, ahead of the mail nobody waits for', async () => {
    const { id, codeHash } = await ask('  New.Buyer+Games@Example.com ');
    const [row] = await db.sql`SELECT * FROM sign_in_codes`;
    expect(row).toEqual({
      id,
      email: 'new.buyer+games@example.com',
      email_normalized: 'new.buyer@example.com',
      code_hash: codeHash,
      wrong_tries: 0,
      created_at: START,
      used_at: null,
    });
    const [message] = await db.sql`SELECT * FROM messages WHERE sign_in_code_id = ${id}`;
    expect(message).toMatchObject({
      recipient: 'new.buyer+games@example.com',
      kind: 'service',
      template_id: SIGN_IN_CODE_TEMPLATE_ID,
      creator_id: null,
      lead_id: null,
      notify_signup_id: null,
      created_at: START,
    });
    expect(jobs).toEqual([
      { name: MESSAGE_SEND_JOB, payload: { messageId: message?.id }, priority: 2 },
    ]);
    // Asking makes nobody an account.
    expect(await accounts('new.buyer@example.com')).toHaveLength(0);
  });

  it('makes an account with the first code, and finds it with the next', async () => {
    const first = await right(await ask('First.Time@Example.com'));
    const [account] = await accounts('first.time@example.com');
    expect(account?.email).toBe('first.time@example.com');
    expect(first).toEqual({ status: 'signed_in', userId: account?.id, newAccount: true });
    expect(await right(await ask('first.time@example.com'))).toEqual({
      status: 'signed_in',
      userId: account?.id,
      newAccount: false,
    });
    expect(await accounts('first.time@example.com')).toHaveLength(1);
  });

  it('tells a signed-in person their address, and none once the account is emptied', async () => {
    const [account] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized)
      VALUES ('told+shop@example.com', 'told@example.com') RETURNING id
    `;
    const id = account?.id ?? '';
    expect(await accountEmail(app, id)).toBe('told+shop@example.com');
    await db.sql`
      UPDATE users SET email = NULL, email_normalized = NULL, deleted_at = now() WHERE id = ${id}
    `;
    expect(await accountEmail(app, id)).toBeNull();
    expect(await accountEmail(app, uuidv7())).toBeNull();
  });

  it('gives a creator the account they have already (Buyer Terms 4.3)', async () => {
    const { userId } = await seedCreator(db.sql, 'coder');
    const [user] = await db.sql<{ email: string }[]>`SELECT email FROM users WHERE id = ${userId}`;
    expect(await right(await ask(user?.email ?? ''))).toEqual({
      status: 'signed_in',
      userId,
      newAccount: false,
    });
  });

  it('sends the code to the address of the account, however it was typed (Buyer Terms 4.5)', async () => {
    await right(await ask('owner@somewhere.example'));
    // At this provider the tag may well be somebody else's mailbox.
    const { id } = await ask('owner+x@somewhere.example');
    expect(await readSentCode(app, id, START)).toMatchObject({
      email: 'owner@somewhere.example',
      emailNormalized: 'owner@somewhere.example',
    });
    const [message] = await db.sql`SELECT recipient FROM messages WHERE sign_in_code_id = ${id}`;
    expect(message?.recipient).toBe('owner@somewhere.example');
  });

  it('opens no account that was made meanwhile with another mailbox', async () => {
    const code = await ask('late+x@somewhere.example');
    await right(await ask('late@somewhere.example'));
    expect(await right(code)).toEqual({ status: 'ended' });
    expect(await accounts('late@somewhere.example')).toHaveLength(1);
  });

  it('works once', async () => {
    const code = await ask('once@example.com');
    expect((await right(code)).status).toBe('signed_in');
    expect(await right(code)).toEqual({ status: 'ended' });
    expect(await readSentCode(app, code.id, START)).toMatchObject({ live: false });
  });

  it('counts wrong tries down, and the third ends it', async () => {
    expect(SIGN_IN_CODE_TRIES).toBe(3);
    const code = await ask('guess@example.com');
    for (const triesLeft of [2, 1]) {
      expect(await wrong(code)).toEqual({ status: 'wrong', triesLeft });
      expect(await readSentCode(app, code.id, START)).toMatchObject({ live: true });
    }
    expect(await wrong(code)).toEqual({ status: 'ended' });
    expect(await readSentCode(app, code.id, START)).toMatchObject({ live: false });
    expect(await right(code)).toEqual({ status: 'ended' });
    expect(await accounts('guess@example.com')).toHaveLength(0);
  });

  it('works for the ten minutes that its email says, from when that went', async () => {
    const waiting = await ask('slow@example.com');
    expect(await readSentCode(app, waiting.id, later(SIGN_IN_CODE_SECONDS - 1))).toMatchObject({
      live: true,
    });
    expect(await right(waiting, later(SIGN_IN_CODE_SECONDS))).toEqual({ status: 'ended' });

    const sent = await ask('slow@example.com');
    await mail(sent.id, later(180));
    expect(await right(sent, later(180 + SIGN_IN_CODE_SECONDS))).toEqual({ status: 'ended' });
    expect((await right(sent, later(179 + SIGN_IN_CODE_SECONDS))).status).toBe('signed_in');
  });

  it('takes two presses at once one after the other: one is signed in, and there is one account', async () => {
    const code = await ask('double@example.com');
    const results = await atOnce(
      db.sql,
      (tx) => tx`SELECT FROM sign_in_codes WHERE id = ${code.id} FOR UPDATE`,
      [() => right(code), () => right(code)],
    );
    expect(results.map(({ status }) => status).sort()).toEqual(['ended', 'signed_in']);
    expect(await accounts('double@example.com')).toHaveLength(1);
  });

  it('counts wrong tries that come at once one by one', async () => {
    const code = await ask('storm@example.com');
    const results = await atOnce(
      db.sql,
      (tx) => tx`SELECT FROM sign_in_codes WHERE id = ${code.id} FOR UPDATE`,
      [() => wrong(code), () => wrong(code), () => wrong(code)],
    );
    // The third one ends the code.
    expect(results.map((result) => ('triesLeft' in result ? result.triesLeft : 0)).sort()).toEqual([
      0, 1, 2,
    ]);
  });

  it('gives two codes of a new address one account, when both are typed at once', async () => {
    const codes = [await ask('twice@example.com'), await ask('twice@example.com')];
    const results = await atOnce(
      db.sql,
      (tx) => tx`SELECT FROM sign_in_codes FOR UPDATE`,
      codes.map((code) => () => right(code)),
    );
    expect(results.map(({ status }) => status)).toEqual(['signed_in', 'signed_in']);
    expect(new Set(results.map((result) => 'userId' in result && result.userId)).size).toBe(1);
    expect(await accounts('twice@example.com')).toHaveLength(1);
  });

  it('knows no other ID', async () => {
    expect(await readSentCode(app, uuidv7(), START)).toBeNull();
    expect(await wrong({ id: uuidv7() })).toEqual({ status: 'ended' });
  });

  it('is held to all that by the database too', async () => {
    const code = await ask('held@example.com');
    await wrong(code);
    const refused = 'a sign-in code works once, and three wrong tries end it';
    await expect(app`UPDATE sign_in_codes SET wrong_tries = 0`).rejects.toThrow(refused);
    await expect(app`UPDATE sign_in_codes SET wrong_tries = 6`).rejects.toThrow(/check constraint/);
    await expect(app`UPDATE sign_in_codes SET code_hash = ${newHash()}`).rejects.toThrow(
      /permission denied/,
    );
    await expect(app`UPDATE sign_in_codes SET email = 'thief@example.com'`).rejects.toThrow(
      /permission denied/,
    );
    await expect(app`UPDATE sign_in_codes SET created_at = now()`).rejects.toThrow(
      /permission denied/,
    );
    await app`UPDATE sign_in_codes SET wrong_tries = ${SIGN_IN_CODE_TRIES}`;
    await expect(app`UPDATE sign_in_codes SET used_at = ${START}`).rejects.toThrow(refused);

    const used = await ask('used@example.com');
    await right(used);
    await expect(
      app`UPDATE sign_in_codes SET used_at = NULL WHERE id = ${used.id}`,
    ).rejects.toThrow(refused);
  });

  it('is brought by a service message to its own address, and the message keeps it', async () => {
    const { id } = await ask('own@example.com');
    const { creatorId } = await seedCreator(db.sql, 'someone');
    const message = {
      kind: 'sign_in_code',
      recipient: 'own@example.com',
      templateId: SIGN_IN_CODE_TEMPLATE_ID,
      signInCodeId: id,
      requestId: 'request-2',
    } as const;
    const send = (over: Partial<Parameters<typeof queueMessage>[2]>) =>
      app.begin((tx) =>
        queueMessage(tx, queue, { ...message, idempotencyKey: `test:${uuidv7()}`, ...over }),
      );
    await expect(send({ recipient: 'other@example.com' })).rejects.toThrow(
      /messages_sign_in_code_recipient/,
    );
    await expect(send({ creatorId })).rejects.toThrow(/messages_sign_in_code/);
    await expect(send({ kind: 'launch' })).rejects.toThrow(/messages_sign_in_code/);
    // A service message still has to be about something.
    await expect(send({ signInCodeId: null })).rejects.toThrow(/messages_check2/);
    await expect(
      app`UPDATE messages SET sign_in_code_id = NULL WHERE sign_in_code_id = ${id}`,
    ).rejects.toThrow('a message keeps the sign-in code it is about');
  });

  it('is deleted within a day, with its email and what we know of that (Privacy Policy 8.1)', async () => {
    const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000);
    const old = await ask('old@example.com', hoursAgo(22.1));
    const recent = await ask('recent@example.com', hoursAgo(21.9));
    await right(old, hoursAgo(22));
    await app`
      UPDATE messages SET sent_at = created_at, provider_id = 'resend-1' WHERE sign_in_code_id = ${old.id}
    `;
    await db.sql`INSERT INTO email_harm (provider_id, reason, at) VALUES ('resend-1', 'bounce', now())`;
    // The app role deletes neither: only the job's function does, and nothing younger.
    await expect(app`DELETE FROM sign_in_codes`).rejects.toThrow(/permission denied/);
    expect(await forgetSignInCodes(app)).toBe(1);
    expect((await db.sql`SELECT id FROM sign_in_codes`).map((row) => row.id)).toEqual([recent.id]);
    expect(await db.sql`SELECT 1 FROM messages WHERE recipient = 'old@example.com'`).toHaveLength(
      0,
    );
    expect(await db.sql`SELECT 1 FROM email_harm`).toHaveLength(0);
    // The account that it made stays.
    expect(await accounts('old@example.com')).toHaveLength(1);
  });
});
