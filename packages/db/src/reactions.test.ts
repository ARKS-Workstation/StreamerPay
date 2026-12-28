import { randomUUID } from 'node:crypto';

import { generateKeyEntry, parseKeyring, type StoredMessageKind } from '@sp/domain';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { pauseCreatorMail, saveCreatorMailChoice } from './creator-mail';
import type { TransactionalQueue } from './messages';
import { kindsUnder, PAUSED_KINDS, recordReaction, type Reaction } from './reactions';
import { importReplies } from './reply-import';
import { closeReply } from './reply-record';
import { storeReply } from './replies';
import { signInCreator } from './sign-in';
import { stopEmails } from './stop-emails';
import { saveEmailPreferences, unsubscribeAddress } from './suppressions';
import { asApp, useMigratedDatabase } from './test-helpers';
import { liftBlock } from './unblock';

/** What people do after an email from a variant (plan 11.6, P25, T34), as the app's role. */
describe('reactions to an email', () => {
  const db = useMigratedDatabase();
  const sealing = parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS');
  const queue: TransactionalQueue = { send: () => Promise.resolve('job') };
  const T0 = new Date('2027-01-10T12:00:00Z');
  const after = (hours: number) => new Date(T0.getTime() + hours * 3_600_000);
  let app: postgres.Sql;
  let variant = '';
  let n = 0;

  beforeAll(async () => {
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    const [row] = await db.sql<{ id: string }[]>`
      INSERT INTO message_variants (step, slot, subject_template, preheader_template, body_template)
      VALUES ('react', 1, 'Subject', 'Preheader', 'First.\n\nSecond.') RETURNING id
    `;
    variant = row?.id ?? '';
  });
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });
  beforeEach(() => {
    n += 1;
  });

  const address = (name: string) => `${name}${n}@streams.example`;
  async function lead(name: string, creatorId: string | null = null): Promise<string> {
    const email = address(name);
    const [row] = await db.sql<{ id: string }[]>`
      INSERT INTO leads (email, email_normalized, import_batch_id, mx_ok, status, creator_id)
      VALUES (${email}, ${email}, ${randomUUID()}, true,
              ${creatorId ? 'signed_up' : 'in_sequence'}, ${creatorId})
      RETURNING id
    `;
    return row?.id ?? '';
  }
  async function creator(name: string): Promise<string> {
    const email = address(name);
    const [user] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
    `;
    const [row] = await db.sql<{ id: string }[]>`
      INSERT INTO creators (user_id, handle) VALUES (${user?.id ?? ''}, ${name + String(n)})
      RETURNING id
    `;
    return row?.id ?? '';
  }
  /** An email sent at `at`; from the variant unless said otherwise. Returns its ID. */
  async function send(
    to: { leadId: string } | { creatorId: string },
    at: Date,
    { kind, plain = false }: { kind?: StoredMessageKind; plain?: boolean } = {},
  ): Promise<string> {
    const id = randomUUID();
    const leadId = 'leadId' in to ? to.leadId : null;
    const creatorId = 'creatorId' in to ? to.creatorId : null;
    const stored = kind ?? (leadId ? 'sequence' : 'service');
    const [step] = await db.sql<{ next: number }[]>`
      SELECT count(*)::int + 1 AS next FROM messages WHERE lead_id = ${leadId} AND kind = 'sequence'
    `;
    await db.sql`
      INSERT INTO messages (id, recipient, lead_id, creator_id, kind, sequence_step, template_id,
                            variant_id, idempotency_key, sent_at)
      SELECT ${id}, coalesce((SELECT email FROM leads WHERE id = ${leadId}), 'someone@streams.example'),
             ${leadId}, ${creatorId}, ${stored},
             ${stored === 'sequence' ? (step?.next ?? 1) : null}, 'test',
             ${plain ? null : variant}, ${`test:${id}`}, ${at}
    `;
    return id;
  }
  const reactions = async (...emails: string[]) => {
    const rows = await db.sql<{ id: string; reaction: Reaction; at: Date }[]>`
      SELECT message_id AS id, reaction, at FROM message_reactions
      WHERE message_id = ANY (${emails}::uuid[]) ORDER BY at, reaction
    `;
    return rows.map(({ id, reaction, at }) => [emails.indexOf(id), reaction, at] as const);
  };
  const record = (leadId: string, reaction: Reaction, at: Date) =>
    app.begin((tx) => recordReaction(tx, { leadId }, reaction, { at }));
  /** Stores what they wrote, and answers with its ID. */
  const write = async (sender: string, text: string, receivedAt: Date, now = receivedAt) => {
    const stored = await storeReply(
      app,
      { queue, sealing },
      {
        providerMessageId: `test:${randomUUID()}`,
        ...{ sender, senderCheck: 'pass', automatic: null, receivedAt },
        words: { subject: 'Re: Hi', text, whole: false, attachments: 0, quotedFor: [] },
      },
      { requestId: 'req_reactions', now },
    );
    if (stored.status !== 'stored') throw new Error(stored.status);
    return stored.id;
  };

  it('count for 72 hours, against the last email from a variant that they had by then', async () => {
    const leadId = await lead('maya');
    const [first, second] = [await send({ leadId }, T0), await send({ leadId }, after(96))];
    const plain = await send({ leadId }, after(97), { plain: true });
    await record(leadId, 'replied', after(-1));
    await record(leadId, 'replied', after(72));
    expect(await reactions(first, second, plain)).toEqual([]);
    const last = new Date(after(72).getTime() - 1);
    await record(leadId, 'replied', last);
    // The same again is one reaction, and the first time stands.
    await record(leadId, 'replied', last);
    await record(leadId, 'signed_in', after(96));
    // An email that is written from none takes nothing from the one before it.
    await record(leadId, 'replied', after(98));
    expect(await reactions(first, second, plain)).toEqual([
      [0, 'replied', last],
      [1, 'signed_in', after(96)],
      [1, 'replied', after(98)],
    ]);
  });

  it('are written down once for two at the same moment', async () => {
    const leadId = await lead('twice');
    const email = await send({ leadId }, T0);
    await Promise.all([1, 2, 3].map(() => record(leadId, 'signed_in', after(1))));
    expect(await reactions(email)).toEqual([[0, 'signed_in', after(1)]]);
  });

  it('are nobody else’s, and never of an email that was not sent', async () => {
    const [mine, theirs] = [await lead('mine'), await lead('theirs')];
    const other = await send({ leadId: theirs }, T0);
    const waiting = randomUUID();
    await db.sql`
      INSERT INTO messages (id, recipient, lead_id, kind, sequence_step, template_id, variant_id,
                            idempotency_key)
      VALUES (${waiting}, ${address('mine')}, ${mine}, 'sequence', 1, 'test', ${variant}, ${`test:${waiting}`})
    `;
    await record(mine, 'replied', after(1));
    await app.begin((tx) =>
      recordReaction(tx, { email: 'nobody@streams.example' }, 'replied', { at: after(1) }),
    );
    await app.begin((tx) => recordReaction(tx, {}, 'replied', { at: after(1) }));
    expect(await reactions(other, waiting)).toEqual([]);
  });

  it('are a sign-in, by the email’s button or not, for whoever they were invited as', async () => {
    const signIn = (name: string, now: Date, token: { leadId: string; messageId: string } | null) =>
      signInCreator(app, {
        provider: 'google',
        subject: `google-${name}${n}`,
        email: address(name),
        ...{ scopes: [], channel: null, lead: token, inviterId: null, signupsOpen: true, now },
      });
    const leadId = await lead('new');
    const first = await send({ leadId }, T0);
    const { creatorId } = await signIn('new', after(2), null);
    expect(await reactions(first)).toEqual([[0, 'signed_in', after(2)]]);
    // Later as the streamer they became, after an email to them as one.
    const nudge = await send({ creatorId }, after(100));
    await signIn('new', after(101), null);
    // By the button of an email to another address of theirs, which stays a lead of its own.
    const spare = await lead('spare');
    const spareEmail = await send({ leadId: spare }, after(200));
    await signIn('new', after(201), { leadId: spare, messageId: spareEmail });
    expect(await reactions(first, nudge, spareEmail)).toEqual([
      [0, 'signed_in', after(2)],
      [1, 'signed_in', after(101)],
      [2, 'signed_in', after(201)],
    ]);
  });

  it('are a reply that a founder settles, from a streamer who joined as from a lead', async () => {
    const creatorId = await creator('joined');
    const leadId = await lead('was', creatorId);
    const invited = await send({ leadId }, T0);
    const reply = await write(address('joined'), 'Who are you?', after(3));
    expect(await reactions(invited)).toEqual([]);
    await app.begin((tx) => closeReply(tx, reply, after(50)));
    // When it arrived, not when a founder came to it.
    expect(await reactions(invited)).toEqual([[0, 'replied', after(3)]]);
    // A mail server whose clock is ahead does not write from the future.
    const late = await lead('ahead');
    const email = await send({ leadId: late }, T0);
    const early = await write(address('ahead'), 'Hello?', after(9), after(1));
    await app.begin((tx) => closeReply(tx, early, after(1)));
    expect(await reactions(email)).toEqual([[0, 'replied', after(1)]]);
  });

  it('are an unsubscribe, by the link, by a switch for its kinds of email, or by a founder', async () => {
    const byLink = await lead('link');
    const linked = await send({ leadId: byLink }, T0);
    const now = after(5);
    await unsubscribeAddress(app, address('link'), { source: 'one_click', now });
    expect(await reactions(linked)).toEqual([[0, 'unsubscribed', now]]);

    const creatorId = await creator('switch');
    const [invite, recap] = [
      await send({ creatorId }, T0),
      await send({ creatorId }, after(1), { kind: 'recap' }),
    ];
    // Turned on, or about a kind that they have not had: nothing.
    await saveEmailPreferences(app, address('switch'), { nudges: false, recaps: true }, after(2));
    expect(await reactions(invite, recap)).toEqual([]);
    await saveCreatorMailChoice(app, creatorId, 'lead_mail', false, after(3));
    expect(await reactions(invite, recap)).toEqual([[0, 'unsubscribed', after(3)]]);
    await saveEmailPreferences(app, address('switch'), { recaps: false }, after(4));
    expect(await reactions(invite, recap)).toEqual([
      [0, 'unsubscribed', after(3)],
      [1, 'unsubscribed', after(4)],
    ]);

    const asked = await lead('asked');
    const email = await send({ leadId: asked }, T0);
    const { userId } = (
      await db.sql<{ userId: string }[]>`SELECT user_id AS "userId" FROM creators LIMIT 1`
    )[0] ?? { userId: '' };
    const change = { founderId: userId, reason: 'They asked on the phone', now: after(6) };
    await stopEmails(app, address('asked'), change);
    expect(await reactions(email)).toEqual([[0, 'unsubscribed', after(6)]]);
  });

  it('are a reply that says stop, against the email they had when they wrote it', async () => {
    const leadId = await lead('stop');
    const [first, second] = [await send({ leadId }, T0), await send({ leadId }, after(70))];
    // It reaches us after the second email went out.
    await write(address('stop'), 'Stop emailing me.', after(69), after(71));
    expect(await reactions(first, second)).toEqual([[0, 'unsubscribed', after(69)]]);

    // By a mail server whose clock is ahead of ours they have not written yet: that is now.
    const early = await send({ leadId: await lead('ahead') }, T0);
    await write(address('ahead'), 'Stop emailing me.', after(3), after(2));
    expect(await reactions(early)).toEqual([[0, 'unsubscribed', after(2)]]);
  });

  it('are no stop that came before we wrote, and none that we put back ourselves', async () => {
    const leadId = await lead('before');
    const email = await send({ leadId }, T0);
    const batch = { id: randomUUID(), actor: 'system:test', file: 'old.mbox', now: after(1) };
    expect(await importReplies(app, { links: [], stops: [leadId] }, batch)).toEqual({
      linked: 0,
      stopped: 1,
    });
    const complained = await lead('spam');
    const reported = await send({ leadId: complained }, T0);
    await app`
      INSERT INTO suppressions (email_normalized, reason, source, created_at)
      VALUES (${address('spam')}, 'complaint', 'test', ${after(1)})
    `;
    // Lifted for a reply, a complaint leaves an unsubscribe behind (Privacy Policy 17.5).
    const replyId = await write(address('spam'), 'Did my payout go out?', after(2));
    const [now] = await app`
      SELECT reason FROM suppressions WHERE email_normalized = ${address('spam')}
    `;
    expect(now?.reason).toBe('unsubscribe');
    expect(
      await app.begin((tx) =>
        liftBlock(tx, {
          ...{ email: address('spam'), by: { replyId, wroteAt: after(2) }, now: after(3) },
        }),
      ),
    ).toBeNull();
    expect(await reactions(email, reported)).toEqual([]);
  });

  it('are a pause as it begins, against an email that it holds back', async () => {
    const creatorId = await creator('pause');
    // The answer to a lead who wants in is no email that a pause would hold back.
    const [invite, answer] = [
      await send({ creatorId }, T0),
      await send({ creatorId }, after(1), { kind: 'reply' }),
    ];
    await pauseCreatorMail(app, creatorId, true, after(2));
    // Paused already: they do not ask for it again.
    const next = await send({ creatorId }, after(3));
    await pauseCreatorMail(app, creatorId, true, after(4));
    await pauseCreatorMail(app, creatorId, false, after(5));
    expect(await reactions(invite, answer, next)).toEqual([[0, 'paused', after(2)]]);
    await pauseCreatorMail(app, creatorId, true, after(6));
    expect(await reactions(invite, answer, next)).toEqual([
      [0, 'paused', after(2)],
      [2, 'paused', after(6)],
    ]);
  });

  it('know the emails behind each switch, and behind a pause', () => {
    expect(kindsUnder('lead_mail').sort()).toEqual(['launch', 'reply', 'sequence', 'service']);
    expect(kindsUnder('nudges')).toEqual(['nudge']);
    expect(kindsUnder('recaps')).toEqual(['recap']);
    expect([...PAUSED_KINDS].sort()).toEqual(['nudge', 'recap', 'service']);
  });

  it('stay as they are written, until their email goes', async () => {
    const leadId = await lead('fixed');
    const email = await send({ leadId }, T0);
    await record(leadId, 'replied', after(1));
    for (const change of [
      (tx: postgres.TransactionSql) => tx`UPDATE message_reactions SET at = now()`,
      (tx: postgres.TransactionSql) => tx`DELETE FROM message_reactions`,
    ]) {
      await expect(asApp(db.sql, change)).rejects.toThrow(/permission denied/);
    }
    await db.sql`DELETE FROM messages WHERE id = ${email}`;
    expect(await reactions(email)).toEqual([]);
  });
});
