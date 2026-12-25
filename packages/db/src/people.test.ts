import { randomBytes, randomUUID } from 'node:crypto';

import { generateKeyEntry, parseKeyring, type SenderCheck } from '@sp/domain';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { pauseCreatorMail } from './creator-mail';
import { recordLeadEngaged } from './engagement';
import { decideQueueItem, openQueueItem } from './founder-queue';
import type { TransactionalQueue } from './messages';
import { tellCreator } from './notices';
import { addressMail, personOf, type Person } from './people';
import { personEvents, personHistory, type HistoryEntry } from './person-history';
import { storeReply } from './replies';
import { labelReply, settleReply } from './reply-record';
import { saveEmailPreferences, unsubscribeAddress } from './suppressions';
import { seedCreator, useMigratedDatabase } from './test-helpers';

const keyring = () => parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS');

/** Whom we write to and what went between us (plan 14.2 Leads, Messages), as the app's role. */
describe('somebody we write to', () => {
  const db = useMigratedDatabase();
  const sealing = keyring();
  const queue: TransactionalQueue = { send: () => Promise.resolve('job') };
  const T0 = new Date('2027-01-10T12:00:00Z');
  const after = (hours: number) => new Date(T0.getTime() + hours * 3_600_000);
  let app: postgres.Sql;
  let founderId = '';
  let n = 0;

  beforeAll(async () => {
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    ({ userId: founderId } = await seedCreator(db.sql, 'ada'));
    await db.sql`INSERT INTO founders (user_id) VALUES (${founderId})`;
  });
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });
  beforeEach(() => {
    n += 1;
  });

  async function lead(
    email: string,
    { normalized = email, name = null as string | null, creatorId = null as string | null } = {},
  ): Promise<string> {
    const [row] = await db.sql<{ id: string }[]>`
      INSERT INTO leads (email, email_normalized, name, import_batch_id, mx_ok, status, creator_id)
      VALUES (${email}, ${normalized}, ${name}, ${randomUUID()}, true,
              ${creatorId ? 'signed_up' : 'imported'}, ${creatorId})
      RETURNING id
    `;
    return row?.id ?? '';
  }
  async function signup(email: string, normalized = email, confirmed = true): Promise<string> {
    const [row] = await db.sql<{ id: string }[]>`
      INSERT INTO notify_signups (game_id, email, email_normalized, confirm_token_hash,
                                  consent_version, confirmed_at)
      SELECT id, ${email}, ${normalized}, ${randomBytes(32).toString('hex')}, 1,
             ${confirmed ? T0 : null}
      FROM games ORDER BY slug LIMIT 1 RETURNING id
    `;
    return row?.id ?? '';
  }
  const known = async (id: string): Promise<Person> => {
    const person = await personOf(app, id);
    if (!person) throw new Error('nobody');
    return person;
  };

  it('is one person by their account, and by any spelling of their address', async () => {
    const { creatorId } = await seedCreator(db.sql, 'maya');
    const form = await lead('maya.old+form@gmail.com', {
      ...{ normalized: 'mayaold@gmail.com', name: 'Maya', creatorId },
    });
    const waits = await signup('ma.ya.old@gmail.com', 'mayaold@gmail.com');
    for (const id of [creatorId, form, waits]) {
      expect(await known(id)).toEqual({
        ...{ name: 'maya', creatorId, leadIds: [form], signupIds: [waits] },
        // Each mailbox once, in the spelling they gave last.
        emails: ['maya@example.com', 'ma.ya.old@gmail.com'],
      });
    }

    // Known by the address alone: they signed up without the email's link.
    const early = await lead('nils@example.com', { name: 'Nils' });
    expect(await known(early)).toEqual({
      ...{ name: 'Nils', creatorId: null, leadIds: [early], signupIds: [] },
      emails: ['nils@example.com'],
    });
    const nils = await seedCreator(db.sql, 'nils');
    expect(await known(early)).toMatchObject({ name: 'nils', creatorId: nils.creatorId });
    // An account that is gone is nobody's.
    await db.sql`UPDATE users SET deleted_at = now() WHERE id = ${nils.userId}`;
    expect(await known(early)).toMatchObject({ name: 'Nils', creatorId: null });
    // One that was emptied too, though its page name stays taken.
    const gone = await seedCreator(db.sql, 'gone');
    await db.sql`
      UPDATE users SET email = NULL, email_normalized = NULL, deleted_at = now()
      WHERE id = ${gone.userId}
    `;
    expect(await known(gone.creatorId)).toMatchObject({ name: 'gone', leadIds: [], emails: [] });
    for (const id of ['not-an-id', randomUUID()]) expect(await personOf(app, id)).toBeNull();
  });

  it('gets what their switches, their stops and their lists say, address by address', async () => {
    const email = `mail${n}@example.com`;
    const mail = () => addressMail(app, email, after(1));
    const everything = ['lead_mail', 'nudges', 'recaps'];
    const fresh = { email, stopped: null, on: everything, launch: false, paused: false };
    expect(await mail()).toEqual(fresh);
    await saveEmailPreferences(app, email, { recaps: false }, T0);
    expect(await mail()).toEqual({ ...fresh, on: ['lead_mail', 'nudges'] });
    await signup(email);
    expect(await mail()).toMatchObject({ launch: true });
    await unsubscribeAddress(app, email, { source: 'test', now: T0 });
    expect(await mail()).toEqual({ ...fresh, stopped: 'unsubscribe', on: [] });
    // Turned on again after it.
    await saveEmailPreferences(app, email, { nudges: true }, T0);
    expect(await mail()).toEqual({ ...fresh, stopped: 'unsubscribe', on: ['nudges'] });
    // After a bounce nothing goes, whatever their switches say.
    await db.sql`UPDATE suppressions SET reason = 'bounce' WHERE email_normalized = ${email}`;
    expect(await mail()).toEqual({ ...fresh, stopped: 'bounce', on: [] });

    const { creatorId } = await seedCreator(db.sql, `paused${n}`);
    await pauseCreatorMail(app, creatorId, true, T0);
    expect(await addressMail(app, `paused${n}@example.com`, after(1))).toMatchObject({
      ...{ on: everything, paused: true },
    });
  });

  describe('their history', () => {
    let person: Person;
    let email = '';
    let leadId = '';
    let creatorId = '';
    const read = (page: { before?: string; limit?: number } = {}, keys = sealing) =>
      personHistory(app, keys, person, { limit: 50, ...page });
    const brief = (entries: readonly HistoryEntry[]) => entries.map(({ what, id }) => [what, id]);

    beforeEach(async () => {
      const handle = `mia${n}`;
      email = `${handle}@example.com`;
      ({ creatorId } = await seedCreator(db.sql, handle));
      leadId = await lead(email, { creatorId });
      person = await known(leadId);
    });

    /** An email of theirs; sent at `at`, unless `row` says otherwise. */
    const send = async (
      at: Date | null,
      row: Record<string, string | number | Date | null> = {},
    ) => {
      const id = randomUUID();
      const message = {
        ...{ id, recipient: email, lead_id: leadId, kind: 'sequence', sequence_step: 1 },
        ...{ template_id: 'lead.e1', idempotency_key: `test:${id}`, sent_at: at, ...row },
      };
      await db.sql`INSERT INTO messages ${db.sql(message)}`;
      return id;
    };
    const write = async (
      text: string,
      receivedAt: Date,
      { sender = email, senderCheck = 'pass' as SenderCheck } = {},
    ) => {
      const stored = await storeReply(
        app,
        { queue, sealing },
        {
          providerMessageId: `test:${randomUUID()}`,
          ...{ sender, senderCheck, automatic: null, receivedAt },
          words: { subject: 'Re: Your code', text, whole: false, attachments: 1, quotedFor: [] },
        },
        { requestId: 'req_people', now: receivedAt },
      );
      if (stored.status !== 'stored') throw new Error(stored.status);
      return stored.id;
    };

    it('is every email and reply between us, the newest first, a page at a time', async () => {
      const stranger = await lead(`stranger${n}@example.com`);
      await send(T0, { recipient: `stranger${n}@example.com`, lead_id: stranger });
      const ours = [
        await send(T0),
        await write('Is this real?', after(2)),
        await send(after(5), {
          ...{ lead_id: null, creator_id: creatorId, kind: 'service', sequence_step: null },
          template_id: 'account.email_change',
        }),
        await write('Thanks!', after(6)),
      ].reverse();
      expect((await read()).map(({ id }) => id)).toEqual(ours);
      const first = await read({ limit: 3 });
      expect(first.map(({ id }) => id)).toEqual(ours.slice(0, 3));
      expect((await read({ limit: 3, before: ours[2] ?? '' })).map(({ id }) => id)).toEqual(
        ours.slice(3),
      );
      expect(await read({ before: ours[3] ?? '' })).toEqual([]);
      // A page that begins at an entry of somebody else shows nothing of anybody's.
      expect(await read({ before: randomUUID() })).toEqual([]);
    });

    it('says of each email what became of it, and what they did after', async () => {
      const [variant] = await db.sql<{ id: string }[]>`
        INSERT INTO message_variants (step, slot, subject_template, preheader_template,
                                      body_template)
        VALUES ('e1', 1, 'Your code is ready', 'Preheader', 'First.\n\nSecond.') RETURNING id
      `;
      const variantId = variant?.id ?? '';
      const sent = await send(after(2), { variant_id: variantId, provider_id: `resend-${n}` });
      await db.sql`
        INSERT INTO message_reactions (message_id, reaction, at) VALUES
          (${sent}, 'unsubscribed', ${after(4)}), (${sent}, 'signed_in', ${after(3)})
      `;
      await db.sql`INSERT INTO email_harm VALUES (${`resend-${n}`}, 'complaint', ${after(4)})`;
      // Made before that one went, and stopped after it.
      const stopped = await send(null, {
        ...{ sequence_step: 2, template_id: 'lead.e2', created_at: after(1) },
        ...{ cancelled_at: after(5), cancel_reason: 'streamer_action' },
      });
      const waits = await send(null, { sequence_step: 3, created_at: after(6) });
      const plain = { what: 'email', to: email, kind: 'sequence', harm: [], reactions: [] };
      expect(await read()).toEqual([
        {
          ...{ ...plain, id: waits, at: after(6), templateId: 'lead.e1', state: 'waiting' },
          ...{ because: null, variant: null, words: null },
        },
        {
          ...{ ...plain, id: stopped, at: after(5), templateId: 'lead.e2', state: 'not_sent' },
          ...{ because: 'streamer_action', variant: null, words: null },
        },
        {
          ...{
            ...plain,
            id: sent,
            at: after(2),
            templateId: 'lead.e1',
            state: 'sent',
            because: null,
          },
          ...{ variant: { id: variantId, subject: 'Your code is ready' }, words: null },
          ...{ reactions: ['signed_in', 'unsubscribed'], harm: ['complaint'] },
        },
      ]);
    });

    it('opens the words that were written to them alone, theirs and ours', async () => {
      const replyId = await write('How much do I earn?', T0);
      const { id: itemId } = await openQueueItem(app, {
        ...{ kind: 'reply', subject: `inbound_reply:${replyId}`, now: after(1) },
        evidence: { why: 'They ask a question', category: 'question', topics: ['earnings'] },
      });
      const [waiting] = await read();
      expect(waiting).toEqual({
        ...{ what: 'reply', id: replyId, at: T0, from: email, senderCheck: 'pass' },
        ...{ category: null, settled: false, item: { id: itemId, open: true } },
        words: {
          ...{ subject: 'Re: Your code', text: 'How much do I earn?' },
          ...{ whole: false, attachments: 1, quotedFor: [] },
        },
      });

      const letter = { subject: 'Re: Your code', text: 'You get 30%.', signature: 'Ada' };
      await decideQueueItem(app, itemId, {
        ...{ founderId, decision: 'answer', now: after(2) },
        letter: { ...letter, accepted: [], queue, sealing, requestId: 'req_people' },
      });
      await app.begin((tx) =>
        tellCreator(tx, queue, {
          ...{ creatorId, key: 'warning:1', requestId: 'req_people', now: after(3) },
          notice: { kind: 'warning', subject: 'A warning', body: 'Read this.' },
        }),
      );
      const [notice, answer, reply] = await read();
      expect(notice).toMatchObject({
        ...{ what: 'email', kind: 'service', templateId: 'account.notice' },
        words: { subject: 'A warning', text: 'Read this.' },
      });
      expect(answer).toMatchObject({
        ...{ what: 'email', kind: 'reply', templateId: 'reply.answer' },
        words: { subject: 'Re: Your code', text: 'You get 30%.\n\nAda' },
      });
      expect(reply).toMatchObject({ settled: true, item: { id: itemId, open: false } });

      // Without the keys, what is sealed stays so, and the rest is here all the same.
      const locked = await read({}, keyring());
      expect(locked.map(({ words }) => words)).toEqual([
        { subject: 'A warning', text: 'Read this.' },
        'sealed',
        'sealed',
      ]);
    });

    it('files a reply as a founder did, or as it was sorted', async () => {
      const id = await write('We play board games only', T0);
      await db.sql`
        UPDATE inbound_replies
        SET model = 'claude', classification = '{"category": "question", "confidence": "low"}'
        WHERE id = ${id}
      `;
      expect((await read())[0]).toMatchObject({ category: 'question', settled: false });
      await app.begin((tx) => labelReply(tx, id, 'not_a_streamer'));
      await settleReply(app, id, after(1));
      expect((await read())[0]).toMatchObject({ category: 'not_a_streamer', settled: true });
    });

    it('has what a player wrote from the address of their notify-me sign-up', async () => {
      const player = `player${n}@example.com`;
      const waits = await signup(player, player, false);
      const again = await signup(`player${n}+two@example.com`, player, false);
      const confirm = await send(T0, {
        ...{ recipient: player, lead_id: null, notify_signup_id: waits, kind: 'service' },
        ...{ sequence_step: null, template_id: 'notify-confirm' },
      });
      const asked = await write('When is it out?', after(1), { sender: player });
      const later = await write('And now?', after(3), { sender: `player${n}+two@example.com` });
      await write('Not mine', after(2), { sender: `other${n}@example.com` });
      for (const id of [waits, again]) {
        person = await known(id);
        expect(brief(await read())).toEqual([
          ['reply', later],
          ['reply', asked],
          ['email', confirm],
        ]);
      }
      // What we know to be somebody's is nobody else's, whatever address it came from.
      person = { ...person, creatorId: null, leadIds: [], signupIds: [await signup(email)] };
      await write('I am a lead', after(4));
      expect(await read()).toEqual([]);
    });

    it('leads to the item in the queue that a reply waits in, or was last settled in', async () => {
      const replyId = await write('How much do I earn?', T0);
      const item = async (subject: string, now: Date) => {
        const evidence = { why: 'They ask a question', category: 'question', topics: [] } as const;
        return (await openQueueItem(app, { kind: 'reply', subject, evidence, now })).id;
      };
      const settle = (id: string) =>
        decideQueueItem(app, id, { founderId, decision: 'done', now: after(4) });
      const shown = async () => (await read())[0];
      const reply = await item(`inbound_reply:${replyId}`, after(1));
      const question = await item(`inbound_question:${replyId}`, after(2));
      expect(await shown()).toMatchObject({ item: { id: question, open: true } });
      await settle(question);
      expect(await shown()).toMatchObject({ item: { id: reply, open: true } });
      await settle(reply);
      expect(await shown()).toMatchObject({ item: { id: question, open: false } });
    });

    it('has the stages of the funnel that they reached, as a lead and as a creator', async () => {
      await recordLeadEngaged(app, { leadId, now: after(1), source: 'oauth_callback' });
      await pauseCreatorMail(app, creatorId, true, after(5));
      const events = await personEvents(app, person, 10);
      expect(events.map(({ event, at, source }) => [event, at, source])).toEqual([
        ['creator.paused', after(5), 'dashboard'],
        ['lead.engaged', after(1), 'oauth_callback'],
      ]);
      expect(await personEvents(app, person, 1)).toHaveLength(1);
    });
  });
});
