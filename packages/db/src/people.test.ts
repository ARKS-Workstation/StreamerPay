import { randomBytes, randomUUID } from 'node:crypto';

import { generateKeyEntry, parseKeyring, type SenderCheck } from '@sp/domain';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { closeAccount } from './closing';
import { pauseCreatorMail } from './creator-mail';
import { recordLeadEngaged } from './engagement';
import { seedOrder } from './fixtures';
import { decideQueueItem, openQueueItem } from './founder-queue';
import type { TransactionalQueue } from './messages';
import { tellCreator } from './notices';
import { addressMail, findPeople, personFacts, personOf, type Person } from './people';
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
    const { creatorId, userId } = await seedCreator(db.sql, 'maya');
    const form = await lead('maya.old+form@gmail.com', {
      ...{ normalized: 'mayaold@gmail.com', name: 'Maya', creatorId },
    });
    const waits = await signup('ma.ya.old@gmail.com', 'mayaold@gmail.com');
    for (const id of [creatorId, userId, form, waits]) {
      expect(await known(id)).toEqual({
        ...{ name: 'maya', creatorId, userIds: [userId], leadIds: [form], signupIds: [waits] },
        // Each mailbox once, in the spelling they gave last.
        emails: ['maya@example.com', 'ma.ya.old@gmail.com'],
      });
    }

    // Known by the address alone: they signed up without the email's link.
    const early = await lead('nils@example.com', { name: 'Nils' });
    expect(await known(early)).toEqual({
      ...{ name: 'Nils', creatorId: null, userIds: [], leadIds: [early], signupIds: [] },
      emails: ['nils@example.com'],
    });
    const nils = await seedCreator(db.sql, 'nils');
    expect(await known(early)).toMatchObject({ name: 'nils', creatorId: nils.creatorId });
    // An account that was emptied is nobody's, though its page name stays taken.
    await db.sql`
      UPDATE users SET email = NULL, email_normalized = NULL, deleted_at = now()
      WHERE id = ${nils.userId}
    `;
    expect(await known(early)).toMatchObject({ name: 'Nils', creatorId: null, userIds: [] });
    expect(await known(nils.creatorId)).toMatchObject({ name: 'nils', leadIds: [], emails: [] });
    for (const id of ['not-an-id', randomUUID(), nils.userId]) {
      expect(await personOf(app, id)).toBeNull();
    }
  });

  /** An account of somebody who only plays. */
  const account = async (email: string, normalized = email): Promise<string> => {
    const [row] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES (${email}, ${normalized}) RETURNING id
    `;
    return row?.id ?? '';
  };

  it('is somebody who only plays, too, by their account or their sign-up', async () => {
    const waits = await signup('olle+games@example.com', 'olle@example.com');
    const userId = await account('olle@example.com');
    for (const id of [userId, waits]) {
      expect(await known(id)).toEqual({
        ...{ name: null, creatorId: null, userIds: [userId], leadIds: [], signupIds: [waits] },
        emails: ['olle@example.com'],
      });
    }
    await closeAccount(app, { userId, scope: 'account', now: T0 });
    expect(await known(waits)).toMatchObject({ userIds: [], emails: ['olle+games@example.com'] });
    expect(await personOf(app, userId)).toBeNull();
  });

  it('is still somebody without their account, until what they bought is settled', async () => {
    const email = 'pia@example.com';
    const old = await account(email);
    const { orderId } = await seedOrder(db.sql, { buyer: { userId: old }, at: T0 });
    await closeAccount(app, { userId: old, scope: 'account', now: T0 });
    expect(await known(old)).toMatchObject({ userIds: [old], emails: [email] });
    expect((await personFacts(app, await known(old))).account).toMatchObject({ deleted: true });
    const found = async () =>
      (await findPeople(app, email, 9)).map(({ id, kind, closed }) => [id, kind, closed]);
    expect(await found()).toEqual([[old, 'account', true]]);

    // They come back with the same address: the account that is open comes first.
    const plays = await account(email);
    for (const id of [old, plays]) expect((await known(id)).userIds).toEqual([plays, old]);
    expect((await personFacts(app, await known(old))).account).toMatchObject({ deleted: false });
    expect(await found()).toEqual([[plays, 'account', false]]);

    await db.sql`UPDATE orders SET status = 'refunded' WHERE id = ${orderId}`;
    await db.sql`UPDATE users SET email = NULL, email_normalized = NULL WHERE id = ${old}`;
    expect(await personOf(app, old)).toBeNull();
    expect((await known(plays)).userIds).toEqual([plays]);
  });

  it('is one person with two accounts, unless both are creators', async () => {
    const { creatorId, userId } = await seedCreator(db.sql, 'tess');
    const form = await lead('tess.old@example.com', { creatorId });
    // Bought a game with the address that they gave us as a lead.
    const plays = await account('tess.old+games@example.com', 'tess.old@example.com');
    for (const id of [creatorId, userId, form, plays]) {
      expect(await known(id)).toMatchObject({
        ...{ creatorId, userIds: [userId, plays], leadIds: [form] },
        emails: ['tess@example.com', 'tess.old+games@example.com'],
      });
    }
    // Then that account signs up as a creator too.
    const [other] = await db.sql<{ id: string }[]>`
      INSERT INTO creators (user_id, handle) VALUES (${plays}, 'tess_two') RETURNING id
    `;
    for (const id of [creatorId, form]) {
      expect(await known(id)).toMatchObject({ creatorId, userIds: [userId] });
    }
    for (const id of [other?.id ?? '', plays]) {
      expect(await known(id)).toMatchObject({ creatorId: other?.id, userIds: [plays] });
    }
  });

  it('is what the page about them says', async () => {
    const { creatorId, userId } = await seedCreator(db.sql, 'vera');
    const day = (date: string) => new Date(`${date}T10:00:00Z`);
    await db.sql`UPDATE users SET created_at = ${day('2027-01-02')} WHERE id = ${userId}`;
    await db.sql`
      UPDATE creators SET created_at = ${day('2027-01-03')}, status = 'suspended'
      WHERE id = ${creatorId}
    `;
    const vera = await lead('vera.old@example.com', { creatorId });
    await db.sql`UPDATE leads SET created_at = ${day('2027-01-01')} WHERE id = ${vera}`;
    await signup('vera@example.com', 'vera@example.com', false);
    // Asked for with the other address, and confirmed there.
    await signup('vera.old@example.com');
    const [game] = await db.sql<{ title: string }[]>`SELECT title FROM games ORDER BY slug LIMIT 1`;
    expect(await personFacts(app, await known(creatorId))).toEqual({
      creator: { handle: 'vera', status: 'suspended', since: day('2027-01-03') },
      account: { since: day('2027-01-02'), deleted: false },
      leads: [
        {
          ...{ id: vera, email: 'vera.old@example.com', status: 'signed_up' },
          importedAt: day('2027-01-01'),
        },
      ],
      waitsFor: [{ game: game?.title, confirmed: true }],
    });
    expect(
      await personFacts(app, { creatorId: null, userIds: [], leadIds: [], signupIds: [] }),
    ).toEqual({ creator: null, account: null, leads: [], waitsFor: [] });
  });

  describe('a search', () => {
    const find = (typed: string, limit = 20) => findPeople(app, typed, limit);
    const ids = async (typed: string) => (await find(typed)).map(({ id }) => id);

    it('finds anybody by what a founder knows of them, each once', async () => {
      const { creatorId, userId } = await seedCreator(db.sql, 'ylva_plays');
      await db.sql`
        INSERT INTO creator_codes (code, creator_id, is_primary)
        VALUES ('SNOWOWL', ${creatorId}, true)
      `;
      await db.sql`
        INSERT INTO channels (creator_id, platform, platform_channel_id, display_name, verified_via)
        VALUES (${creatorId}, 'twitch', '777', 'Winter Nights', 'oauth')
      `;
      const form = await lead('ylva.first@example.com', { name: 'Ylva Berg', creatorId });
      await db.sql`
        UPDATE leads SET channel_url_hint = 'https://www.twitch.tv/ylva_old' WHERE id = ${form}
      `;
      await signup('ylva.first+launch@example.com', 'ylva.first@example.com');
      const found = {
        ...{ id: creatorId, kind: 'creator', name: 'ylva_plays' },
        ...{ email: 'ylva_plays@example.com', since: expect.any(Date) as Date, closed: false },
      };
      // By the handle, the address, the code, the channel, and what they gave as a lead.
      for (const typed of [
        ...['ylva_plays', '@Ylva_Plays', ' ylva ', 'ylva_plays@example.com', 'snowowl'],
        ...['winter nights', 'Ylva Berg', 'twitch.tv/ylva_old', 'ylva.first+launch'],
        'ylva.first+anything@example.com',
      ]) {
        const exact = ['ylva_plays@example.com', 'ylva.first+anything@example.com'].includes(typed);
        expect([typed, await find(typed)]).toEqual([typed, [{ ...found, exact }]]);
      }
      // Their account finds the same person, whose page is the creator's.
      expect((await known(userId)).creatorId).toBe(creatorId);

      // Without an account they are the lead, or else the sign-up, that they left us.
      const moa = await lead('moa@example.com', { name: 'Moa' });
      await signup('moa@example.com');
      expect(await find('moa@')).toEqual([expect.objectContaining({ id: moa, kind: 'lead' })]);
      const siri = await signup('siri@example.com');
      const again = await signup('siri+two@example.com', 'siri@example.com', false);
      await db.sql`UPDATE notify_signups SET created_at = '2026-01-01' WHERE id = ${siri}`;
      // As the newest of what they left us.
      expect(await find('siri')).toEqual([
        expect.objectContaining({
          ...{ id: again, kind: 'signup', name: null, email: 'siri+two@example.com' },
        }),
      ]);
      const other = await findPeople(app, '@example.com', 1, { others: true });
      expect(other.map(({ kind }) => kind)).toEqual(['signup']);
      const plays = await account('elis@example.com');
      for (const typed of ['elis@example.com', 'Elis+games@Example.com']) {
        expect(await find(typed)).toEqual([
          expect.objectContaining({ id: plays, kind: 'account', email: 'elis@example.com' }),
        ]);
      }
      await closeAccount(app, { userId: plays, scope: 'account', now: T0 });
      expect(await find('elis@example.com')).toEqual([]);
    });

    it('finds a creator who closed their account, by the name and code that stay', async () => {
      const { creatorId, userId } = await seedCreator(db.sql, 'rut_plays');
      await db.sql`
        INSERT INTO creator_codes (code, creator_id, is_primary)
        VALUES ('NORTHWIND', ${creatorId}, true)
      `;
      const { orderId } = await seedOrder(db.sql, { buyer: { userId }, at: T0 });
      await closeAccount(app, { userId, scope: 'account', now: T0 });
      const email = 'rut_plays@example.com';
      const found = (address: string | null) => [
        expect.objectContaining({
          ...{ id: creatorId, kind: 'creator', name: 'rut_plays', email: address, closed: true },
        }),
      ];
      // Their address stays while something that they bought is open.
      for (const typed of ['@Rut_Plays', 'northwind', email]) {
        expect([typed, await find(typed)]).toEqual([typed, found(email)]);
      }
      expect(await known(creatorId)).toMatchObject({ userIds: [userId], emails: [email] });

      await db.sql`UPDATE orders SET status = 'refunded' WHERE id = ${orderId}`;
      await db.sql`UPDATE users SET email = NULL, email_normalized = NULL WHERE id = ${userId}`;
      for (const typed of ['@Rut_Plays', 'northwind']) {
        expect([typed, await find(typed)]).toEqual([typed, found(null)]);
      }
      expect(await find(email)).toEqual([]);
      expect(await known(creatorId)).toMatchObject({ name: 'rut_plays', emails: [] });
    });

    it('finds one who closed their account and started over: the open one is theirs now', async () => {
      const email = 'sol_plays@example.com';
      const { creatorId: first, userId } = await seedCreator(db.sql, 'sol_plays');
      await seedOrder(db.sql, { buyer: { userId }, at: T0 });
      await closeAccount(app, { userId, scope: 'account', now: T0 });
      const waits = await signup(email);
      expect((await known(waits)).creatorId).toBe(first);
      const [second] = await db.sql<{ id: string }[]>`
        INSERT INTO creators (user_id, handle) VALUES (${await account(email)}, 'sol_again')
        RETURNING id
      `;
      const now = second?.id ?? '';
      expect((await known(waits)).creatorId).toBe(now);
      expect((await find(email)).map(({ id, closed }) => [id, closed]).toSorted()).toEqual(
        [
          [first, true],
          [now, false],
        ].toSorted(),
      );
      // What only the form has of them leads to the open one alone.
      await lead(email, { name: 'Sol Berg' });
      expect(await ids('sol berg')).toEqual([now]);
    });

    it('finds the creator that a lead became without the email’s link', async () => {
      const { creatorId } = await seedCreator(db.sql, 'tuva_plays');
      await lead('tuva_plays@example.com', { name: 'Tuva Lind' });
      expect(await find('tuva lind')).toEqual([
        expect.objectContaining({ id: creatorId, kind: 'creator', name: 'tuva_plays' }),
      ]);
    });

    it('knows somebody whose account has gone by the address they left as a lead', async () => {
      const { creatorId, userId } = await seedCreator(db.sql, 'gone_plays');
      const form = await lead('gone.first@example.com', { creatorId });
      await db.sql`
        UPDATE users SET email = NULL, email_normalized = NULL, deleted_at = now()
        WHERE id = ${userId}
      `;
      expect(await find('gone.first@example.com')).toEqual([
        expect.objectContaining({ id: creatorId, email: 'gone.first@example.com', exact: true }),
      ]);
      expect(await known(creatorId)).toMatchObject({
        ...{ leadIds: [form], emails: ['gone.first@example.com'] },
      });
    });

    it('starts with the address itself, then the newest, and stops at its limit', async () => {
      const at = async (table: 'leads' | 'notify_signups', id: string, day: string) => {
        await db.sql`UPDATE ${db.sql(table)} SET created_at = ${day}::date WHERE id = ${id}`;
        return id;
      };
      const old = await at('leads', await lead('ture@example.org'), '2026-01-01');
      const mid = await at('notify_signups', await signup('not.ture@example.org'), '2026-02-01');
      const late = await at('leads', await lead('ture@example.organic'), '2026-03-01');
      expect(await ids('ture@example.org')).toEqual([old, late, mid]);
      expect((await find('ture@example.org', 2)).map(({ id }) => id)).toEqual([old, late]);
    });

    it('takes what was typed as it is, and nothing for nothing', async () => {
      await lead('under_score@example.net', { name: '100% Horror' });
      expect(await ids('under_score')).toHaveLength(1);
      for (const typed of ['', '  ', '@', 'under%score', 'underxscore', 'under\\_score', '%%%']) {
        expect([typed, await ids(typed)]).toEqual([typed, []]);
      }
      expect(await ids('100% h')).toHaveLength(1);
    });
  });

  it('gets what their switches, their stops and their lists say, address by address', async () => {
    const email = `mail${n}@example.com`;
    const mail = () => addressMail(app, email, after(1));
    const everything = ['lead_mail', 'nudges', 'recaps'];
    const usual = { launch: false, paused: false, closed: false };
    const fresh = { email, stopped: null, on: everything, ...usual };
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

  it('gets nothing that we start once their account is closed, unless they are a lead', async () => {
    const email = `closed${n}@example.com`;
    const { userId } = await seedCreator(db.sql, `closed${n}`);
    await seedOrder(db.sql, { buyer: { userId }, at: T0 });
    const mail = () => addressMail(app, email, after(1));
    expect(await mail()).toMatchObject({ closed: false });
    await closeAccount(app, { userId, scope: 'account', now: T0 });
    expect(await mail()).toMatchObject({ stopped: null, on: [], launch: false, closed: true });
    // The launch of a game that they asked to hear of is not ours to start.
    await signup(email);
    expect(await mail()).toMatchObject({ on: [], launch: true, closed: true });
    // Back in the list of a form, or with another account, the address is in use again.
    await lead(email);
    expect(await mail()).toMatchObject({ on: ['lead_mail', 'nudges', 'recaps'], closed: false });
    await db.sql`DELETE FROM leads WHERE email = ${email}`;
    expect(await mail()).toMatchObject({ closed: true });
    await account(email);
    expect(await mail()).toMatchObject({ on: ['lead_mail', 'nudges', 'recaps'], closed: false });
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
      // What a buyer writes goes to support.
      if (stored.status === 'repeated') throw new Error(stored.status);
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

    /** The receipt of a game that an account bought, sent at `at`. */
    const receipt = async (userId: string, recipient: string, at: Date) => {
      const { orderId } = await seedOrder(db.sql, { buyer: { userId }, at: T0 });
      return send(at, {
        ...{ recipient, lead_id: null, order_id: orderId, kind: 'service', sequence_step: null },
        template_id: 'receipt',
      });
    };

    it('has the receipts of what they bought, and what they wrote as a player', async () => {
      const player = `buyer${n}@example.com`;
      const userId = await account(player);
      const bought = await receipt(userId, player, after(1));
      const asked = await write('It does not start', after(2), { sender: player });
      person = await known(userId);
      expect(brief(await read())).toEqual([
        ['support', asked],
        ['email', bought],
      ]);
    });

    it('has the receipts of both, from somebody with an account more to play with', async () => {
      const { creatorId: streams, userId } = await seedCreator(db.sql, `streams${n}`);
      await lead(`plays${n}@example.com`, { creatorId: streams });
      const plays = await account(`plays${n}@example.com`);
      const bought = [
        await receipt(userId, `streams${n}@example.com`, after(2)),
        await receipt(plays, `plays${n}@example.com`, after(1)),
      ];
      person = await known(streams);
      expect((await read()).map(({ id }) => id)).toEqual(bought);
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
