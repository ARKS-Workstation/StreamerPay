import { randomUUID } from 'node:crypto';

import {
  generateKeyEntry,
  isCommercial,
  MESSAGE_KINDS,
  parseKeyring,
  sendPolicy,
  type MessageKind,
} from '@sp/domain';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { TransactionalQueue } from './messages';
import { applyResendEvent, storeProviderEvent } from './provider-events';
import { QUEUE_KINDS } from './queue-kinds';
import { storeReply, type IncomingReply } from './replies';
import {
  recipientState,
  saveEmailPreferences,
  unsubscribeAddress,
  type SuppressionReason,
} from './suppressions';
import { atOnce, seedCreator, useMigratedDatabase } from './test-helpers';
import { liftBlock, unblockAddress } from './unblock';

/** Mail to an address that was stopped starts again (Privacy Policy 17.5), as the app's role. */
describe('letting mail to an address through again', () => {
  const db = useMigratedDatabase();
  const sealing = parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS');
  const EARLIER = new Date('2027-01-02T10:00:00Z');
  const BLOCKED = new Date('2027-01-05T10:00:00Z');
  const WROTE = new Date('2027-01-08T10:00:00Z');
  const queue: TransactionalQueue = { send: () => Promise.resolve('job') };
  let app: postgres.Sql;
  let n = 0;
  let email = '';

  beforeAll(() => {
    app = postgres(db.url, {
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  });
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });
  const somebodyElse = () => {
    n += 1;
    email = `maya${n}@streams.example`;
  };
  beforeEach(somebodyElse);

  const block = async (reason: SuppressionReason, address = email): Promise<string> => {
    const [row] = await app<{ id: string }[]>`
      INSERT INTO suppressions (email_normalized, reason, source, created_at)
      VALUES (${address}, ${reason}, 'test', ${BLOCKED})
      ON CONFLICT (email_normalized) DO UPDATE SET reason = excluded.reason
      RETURNING id
    `;
    return row?.id ?? '';
  };
  const blockNow = async () => {
    const [row] = await app<{ id: string; reason: SuppressionReason }[]>`
      SELECT id, reason FROM suppressions WHERE email_normalized = ${email}
    `;
    return row;
  };
  const lead = (status: string) =>
    db.sql`
      INSERT INTO leads (email, email_normalized, import_batch_id, mx_ok, status)
      VALUES (${email}, ${email}, ${randomUUID()}, true, ${status})
    `;
  const leadStatus = async () => {
    const [row] = await db.sql<{ status: string }[]>`
      SELECT status FROM leads WHERE email_normalized = ${email}
    `;
    return row?.status;
  };
  /** Signs up for a launch, and confirms it. */
  const joinLaunchList = (at: Date) =>
    db.sql`
      INSERT INTO notify_signups (game_id, email, email_normalized, confirm_token_hash,
                                  consent_version, confirmed_at)
      SELECT id, ${email}, ${email}, ${randomUUID().replaceAll('-', '').repeat(2)}, 1, ${at}
      FROM games WHERE slug = 'horror'
    `;
  /** Stores a reply of theirs, and answers with its ID. */
  const write = async (text = 'Did my payout go out?', over: Partial<IncomingReply> = {}) => {
    const stored = await storeReply(
      app,
      { queue, sealing },
      {
        providerMessageId: `test:${randomUUID()}`,
        sender: email,
        senderCheck: 'pass',
        words: { subject: 'Hi', text, whole: false, attachments: 0, quotedFor: [] },
        automatic: null,
        receivedAt: WROTE,
        ...over,
      },
      { requestId: 'req_unblock', now: WROTE },
    );
    if (stored.status !== 'stored') throw new Error(stored.status);
    return stored.id;
  };
  const state = (address = email) => recipientState(app, address, WROTE);
  /** The kinds of mail that would go now, an answer to what they wrote at `askedAt` among them. */
  const KINDS = Object.keys(MESSAGE_KINDS) as MessageKind[];
  const goes = async (askedAt: Date | null = WROTE) => {
    const now = await state();
    return KINDS.filter((kind) => sendPolicy(kind, now, askedAt).send);
  };
  const PERSONAL = KINDS.filter((kind) => !isCommercial(kind));
  const audited = (blockId: string) =>
    db.sql<{ actor: string; before: unknown; after: unknown; reason: string; at: Date }[]>`
      SELECT actor, before, after, reason, at FROM audit_log
      WHERE action = 'email.unblock' AND entity = ${`suppression:${blockId}`}
    `;

  it('lifts a bounce when they write to us from the address itself', async () => {
    const id = await block('bounce');
    await lead('bounced');
    expect(await goes()).toEqual([]);
    const reply = await write();
    // Everything but the launch email, which goes by a list that they are not on.
    expect(await goes()).toEqual(KINDS.filter((kind) => kind !== 'launch'));
    expect(await leadStatus()).toBe('engaged');

    // On record, and without the address: the log is kept for good.
    expect(await audited(id)).toEqual([
      {
        actor: 'system:replies',
        before: { stopped: 'bounce' },
        after: { stopped: null, reply },
        reason: 'They wrote to us from the address itself',
        at: WROTE,
      },
    ]);
    const named = await db.sql`SELECT 1 FROM audit_log a WHERE position(${email} IN a::text) > 0`;
    expect(named).toHaveLength(0);
  });

  it('tells the founders at once to take the address off Resend’s own list', async () => {
    await block('complaint');
    const reply = await write();
    const [item] = await db.sql`
      SELECT evidence, urgent FROM founder_queue_items
      WHERE kind = 'email_unblock' AND subject = ${`inbound_reply:${reply}`} AND status = 'open'
    `;
    expect(item).toEqual({ evidence: { because: 'complaint' }, urgent: true });

    const kind = QUEUE_KINDS.email_unblock;
    // The address is read as a founder opens the item: the queue holds none.
    expect(await kind.detail?.({ sql: app, sealing }, reply)).toEqual([
      { heading: 'The address', rows: [{ label: 'Address', value: { code: email } }] },
    ]);
    expect(await kind.detail?.({ sql: app, sealing }, randomUUID())).toEqual([
      { heading: 'The address', text: 'Their email is no longer here.' },
    ]);
    expect(kind.show({ because: 'complaint' })[0]?.text).toContain('was marked as spam there');
    expect(kind.show({ because: 'bounce' })[0]?.text).toContain('An email of ours to it bounced');
  });

  it('after a complaint, sends what they ask for and no more', async () => {
    await saveEmailPreferences(app, email, { nudges: true }, EARLIER);
    await joinLaunchList(EARLIER);
    await lead('complained');
    await block('complaint');
    await write();
    expect(await state()).toEqual({
      suppression: 'unsubscribe',
      preferences: { lead_mail: false, nudges: false, recaps: false },
      paused: false,
      unsubscribedAt: BLOCKED,
      onLaunchList: false,
    });
    // The answer to what they have just written goes; one to an older email does not.
    expect(await goes()).toEqual(PERSONAL);
    expect(await goes(EARLIER)).toEqual(PERSONAL.filter((kind) => kind !== 'answer'));
    expect(await leadStatus()).toBe('unsubscribed');
  });

  it('puts back an unsubscribe that a bounce took the place of', async () => {
    await lead('in_sequence');
    await unsubscribeAddress(app, email, { source: 'unsubscribe_link', now: EARLIER });
    // They asked for the launch email after it, which still comes.
    await joinLaunchList(BLOCKED);
    await block('bounce');
    await db.sql`UPDATE leads SET status = 'bounced' WHERE email_normalized = ${email}`;
    await write();
    expect(await state()).toEqual({
      suppression: 'unsubscribe',
      preferences: { lead_mail: false, nudges: false, recaps: false },
      paused: false,
      unsubscribedAt: EARLIER,
      onLaunchList: true,
    });
    expect(await goes()).toEqual(KINDS.filter((kind) => !isCommercial(kind) || kind === 'launch'));
    expect(await leadStatus()).toBe('unsubscribed');
  });

  it('leaves a single switch as they set it', async () => {
    await saveEmailPreferences(app, email, { recaps: false, nudges: true }, EARLIER);
    await block('bounce');
    await write();
    expect(await state()).toMatchObject({
      suppression: null,
      preferences: { lead_mail: null, nudges: true, recaps: false },
    });
  });

  it('knows the address by its other spellings', async () => {
    await block('bounce', `mayaplays${n}@gmail.com`);
    await write('Hi', { sender: `maya.plays${n}+games@googlemail.com` });
    expect((await state(`mayaplays${n}@gmail.com`)).suppression).toBeNull();
  });

  it('names the address as we write it, which is how Resend’s list has it', async () => {
    const kind = QUEUE_KINDS.email_unblock;
    const sender = `maya.plays${n}+games@googlemail.com`;
    email = `mayaplays${n}@gmail.com`;
    await block('bounce');
    await db.sql`
      INSERT INTO leads (email, email_normalized, import_batch_id, mx_ok, status)
      VALUES (${`maya.plays${n}@gmail.com`}, ${email}, ${randomUUID()}, true, 'bounced')
    `;
    const rows = async (id: string) => (await kind.detail?.({ sql: app, sealing }, id))?.[0]?.rows;
    const reply = await write('Hi', { sender });
    const from = { label: 'They wrote from', value: { code: sender } };
    expect(await rows(reply)).toEqual([
      { label: 'Address', value: { code: `maya.plays${n}@gmail.com` } },
      from,
    ]);
    // A streamer whose account has it in a third way.
    const { userId } = await seedCreator(db.sql, `spelled_${n}`);
    await db.sql`
      UPDATE users SET email = ${email}, email_normalized = ${email} WHERE id = ${userId}
    `;
    expect(await rows(reply)).toEqual([
      { label: 'Address', value: { code: `maya.plays${n}@gmail.com` } },
      { label: 'Address', value: { code: email } },
      from,
    ]);
  });

  it('lifts nothing for what they wrote before the block, however late it is stored', async () => {
    await lead('complained');
    const id = await block('complaint');
    const early = { receivedAt: new Date(BLOCKED.getTime() - 5 * 60_000) };
    await write('Who are you?', early);
    expect(await blockNow()).toEqual({ id, reason: 'complaint' });
    expect(await leadStatus()).toBe('complained');
    expect(await audited(id)).toEqual([]);

    // One that took the place of an unsubscribe counts from what told us of it.
    somebodyElse();
    await unsubscribeAddress(app, email, { source: 'test', now: EARLIER });
    const eventId = `evt_later_${n}`;
    const event = { provider: 'resend', eventId, type: 'email.complained', payload: {} } as const;
    await storeProviderEvent(app, { ...event, now: BLOCKED });
    const harm = () => ({
      ...{ reason: 'complaint' as const, recipients: [email], emailId: null },
    });
    await applyResendEvent(app, eventId, harm, BLOCKED);
    await write('Who are you?', early);
    expect((await blockNow())?.reason).toBe('complaint');
    await write('I am back');
    expect((await blockNow())?.reason).toBe('unsubscribe');
  });

  it('lifts nothing for a stop, a program, an unverified sender or another address', async () => {
    const id = await block('complaint');
    await write('Stop emailing me.');
    await write('I am away until Monday.', { automatic: 'auto_reply' });
    for (const senderCheck of ['none', 'fail'] as const) await write('Hello?', { senderCheck });
    await write('Hello?', { sender: `other${n}@streams.example` });
    expect(await blockNow()).toEqual({ id, reason: 'complaint' });
    expect(await audited(id)).toEqual([]);
  });

  it('lifts no block of a founder’s, and has nothing to do where there is none', async () => {
    await write();
    expect(await blockNow()).toBeUndefined();
    const id = await block('manual');
    await write();
    expect(await blockNow()).toEqual({ id, reason: 'manual' });
    const told = await db.sql`
      SELECT 1 FROM founder_queue_items q JOIN inbound_replies r ON q.subject = 'inbound_reply:' || r.id
      WHERE q.kind = 'email_unblock' AND r.sender = ${email}
    `;
    expect(told).toHaveLength(0);
    // What names no mailbox is stored like any other.
    await expect(write('Hi', { sender: 'nobody' })).resolves.toMatch(/-/);
  });

  it('lifts one block once: the next one needs its own', async () => {
    const first = await block('complaint');
    await write();
    const second = await blockNow();
    expect(second?.reason).toBe('unsubscribe');
    expect(second?.id).not.toBe(first);
    // They write again: nothing more is lifted, and nobody is told again.
    await write('And another thing');
    expect(await blockNow()).toEqual(second);

    // They mark another email as spam, and write again.
    await block('complaint');
    await write('Sorry, wrong button');
    expect((await blockNow())?.reason).toBe('unsubscribe');
    expect(await audited(first)).toHaveLength(1);
    expect(await audited(second?.id ?? '')).toHaveLength(1);
  });

  it('is a founder’s to do for somebody who wrote from elsewhere, with a reason', async () => {
    const founderId = randomUUID();
    const lift = (reason: string) =>
      app.begin((tx) => liftBlock(tx, { email, by: { founderId, reason }, now: WROTE }));
    expect(await lift('They asked')).toBeNull();

    const id = await block('manual');
    await lead('bounced');
    expect(await lift('They wrote from their work address')).toEqual({
      because: 'manual',
      unsubscribed: false,
    });
    expect(await blockNow()).toBeUndefined();
    expect(await leadStatus()).toBe('engaged');
    expect(await audited(id)).toMatchObject([
      {
        actor: `founder:${founderId}`,
        after: { stopped: null },
        reason: 'They wrote from their work address',
      },
    ]);

    await block('complaint');
    expect(await lift('They asked')).toEqual({ because: 'complaint', unsubscribed: true });
    // An unsubscribe is theirs to change, by the switches.
    expect(await lift('They asked')).toBeNull();
    expect((await blockNow())?.reason).toBe('unsubscribe');
  });

  it('is asked for by address, in any spelling, and never with the address as the reason', async () => {
    const change = { founderId: randomUUID(), reason: 'They wrote from their work', now: WROTE };
    const typed = `  Maya.Plays${n}+games@gmail.com `;
    const normalized = `mayaplays${n}@gmail.com`;
    expect(await unblockAddress(app, typed, change)).toEqual({
      ...{ email: typed.trim().toLowerCase(), lifted: null },
    });
    const id = await block('bounce', normalized);
    await expect(unblockAddress(app, 'maya', change)).rejects.toMatchObject({ code: 'email' });
    await expect(
      unblockAddress(app, typed, { ...change, reason: `They wrote from ${email}` }),
    ).rejects.toMatchObject({ code: 'reason' });
    expect(await audited(id)).toEqual([]);

    expect(await unblockAddress(app, typed, change)).toMatchObject({
      lifted: { because: 'bounce', unsubscribed: false },
    });
    expect((await state(normalized)).suppression).toBeNull();
    expect(await audited(id)).toMatchObject([{ actor: `founder:${change.founderId}` }]);
  });

  it('lifts it once for two replies at once', async () => {
    const id = await block('bounce');
    await atOnce(db.sql, (tx) => tx`SELECT 1 FROM suppressions WHERE id = ${id} FOR UPDATE`, [
      () => write('One'),
      () => write('Two'),
    ]);
    expect(await audited(id)).toHaveLength(1);
    expect(await blockNow()).toBeUndefined();
  });

  it('keeps a complaint that comes while a bounce is being lifted', async () => {
    const id = await block('bounce');
    const eventId = `evt_unblock_${n}`;
    await storeProviderEvent(app, {
      provider: 'resend',
      eventId,
      type: 'email.complained',
      payload: {},
      now: WROTE,
    });
    // It waits for the lift, and finds no block when its turn comes.
    await atOnce(
      db.sql,
      async (tx) => {
        await tx`SET LOCAL ROLE sp_app`;
        await liftBlock(tx, { email, by: { founderId: 'x', reason: 'They asked' }, now: WROTE });
      },
      [
        () =>
          applyResendEvent(
            app,
            eventId,
            () => ({ reason: 'complaint', recipients: [email], emailId: null }),
            WROTE,
          ),
      ],
    );
    expect((await blockNow())?.reason).toBe('complaint');
    expect((await blockNow())?.id).not.toBe(id);
  });

  describe('what the database refuses the app', () => {
    const record = (blockId: string, entry: { actor: string; reply?: string; reason?: string }) =>
      app`
        INSERT INTO audit_log (actor, action, entity, after, reason)
        VALUES (${entry.actor}, 'email.unblock', ${`suppression:${blockId}`},
                ${app.json(entry.reply ? { reply: entry.reply } : {})}, ${entry.reason ?? null})
      `;
    const remove = () => app`DELETE FROM suppressions WHERE email_normalized = ${email}`;
    const ON_RECORD = /a block is lifted only on record/;

    it('lifting a block that the audit log does not name', async () => {
      await block('bounce');
      await expect(remove()).rejects.toThrow(ON_RECORD);
      await record(randomUUID(), { actor: 'founder:x', reason: 'Another block' });
      await expect(remove()).rejects.toThrow(ON_RECORD);
    });

    it('lifting it with a record that proves nothing', async () => {
      const id = await block('bounce');
      const actor = 'system:replies';
      await record(id, { actor });
      await record(id, { actor, reply: 'none' });
      await record(id, { actor, reply: await write('Hi', { senderCheck: 'none' }) });
      const other = `other${n}@streams.example`;
      await record(id, { actor, reply: await write('Hi', { sender: other }) });
      await record(id, { actor: 'founder:x' });
      await expect(remove()).rejects.toThrow(ON_RECORD);
      // One that does.
      await record(id, { actor: 'founder:x', reason: 'They asked' });
      await expect(remove()).resolves.toMatchObject({ count: 1 });
    });

    it('lifting an unsubscribe, or a founder’s block that only a reply speaks for', async () => {
      await record(await block('unsubscribe'), { actor: 'founder:x', reason: 'They asked' });
      await expect(remove()).rejects.toThrow(ON_RECORD);
      somebodyElse();
      const id = await block('manual');
      await record(id, { actor: 'system:replies', reply: await write() });
      await expect(remove()).rejects.toThrow(ON_RECORD);
    });

    it('forgetting that they marked an email as spam', async () => {
      const id = await block('complaint');
      await record(id, { actor: 'founder:x', reason: 'They asked' });
      await expect(remove()).rejects.toThrow(/after a complaint an address stays unsubscribed/);
      expect((await blockNow())?.reason).toBe('complaint');
    });

    it('changing the block instead: its reason, its day or its ID', async () => {
      const id = await block('bounce');
      await record(id, { actor: 'founder:x', reason: 'They asked' });
      await expect(
        app`UPDATE suppressions SET reason = 'unsubscribe' WHERE id = ${id}`,
      ).rejects.toThrow(/only moves from unsubscribe to a stricter reason/);
      for (const column of ['id', 'created_at', 'email_normalized']) {
        await expect(
          app`UPDATE suppressions SET ${app(column)} = DEFAULT WHERE id = ${id}`,
        ).rejects.toThrow(/permission denied/);
      }
    });
  });
});
