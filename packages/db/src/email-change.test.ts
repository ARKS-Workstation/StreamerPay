import { randomUUID } from 'node:crypto';

import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { saveCreatorMailChoice } from './creator-mail';
import {
  askEmailChange,
  confirmEmailChange,
  EMAIL_CHANGE_TEMPLATE_ID,
  emailChangeLink,
} from './email-change';
import { MESSAGE_SEND_JOB, type TransactionalQueue } from './messages';
import { emailPreferences } from './suppressions';
import { atOnce, seedCreator, useMigratedDatabase } from './test-helpers';

/** A new address for a creator whose old one our emails no longer reach, as the app's role. */
describe('a new address after a bounce (Creator Terms 26.6)', () => {
  const db = useMigratedDatabase();
  let app: postgres.Sql;
  const NOW = new Date('2027-03-03T09:00:00Z');
  const hours = (count: number) => new Date(NOW.getTime() + count * 3_600_000);
  let n = 0;
  let creatorId = '';
  let userId = '';
  let old = '';
  let fresh = '';
  const jobs: unknown[] = [];
  const queue: TransactionalQueue = {
    send: async (name, { payload }) => {
      jobs.push([name, payload]);
      return 'job';
    },
  };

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
  beforeEach(async () => {
    n += 1;
    ({ creatorId, userId } = await seedCreator(db.sql, `moved_${n}`));
    old = `moved_${n}@example.com`;
    fresh = `fresh_${n}@example.com`;
    jobs.length = 0;
  });

  const stop = (reason: string, email = old) => db.sql`
    INSERT INTO suppressions (email_normalized, reason, source) VALUES (${email}, ${reason}, 'test')
    ON CONFLICT (email_normalized) DO UPDATE SET reason = excluded.reason
  `;
  const ask = (email = fresh, now = NOW) =>
    askEmailChange(app, queue, { creatorId, email, requestId: 'req_change', now });
  /** Asks for a new address, and gives the ID of the email with its link. */
  const asked = async (email = fresh): Promise<string> => {
    expect(await ask(email)).toBe('asked');
    const [message] = await db.sql<{ id: string }[]>`
      SELECT id FROM messages WHERE creator_id = ${creatorId} ORDER BY id DESC LIMIT 1
    `;
    return message?.id ?? '';
  };
  const link = (messageId: string, now = NOW, creator = creatorId) =>
    emailChangeLink(app, { messageId, creatorId: creator, now });
  const confirm = (messageId: string, now = NOW, creator = creatorId) =>
    confirmEmailChange(app, { messageId, creatorId: creator, now });
  const address = async () => {
    const [user] = await db.sql<{ email: string; normalized: string }[]>`
      SELECT email, email_normalized AS normalized FROM users WHERE id = ${userId}
    `;
    return user && { ...user };
  };
  const audit = () => db.sql<{ actor: string; before: unknown; after: unknown; at: Date }[]>`
    SELECT actor, before, after, at FROM audit_log
    WHERE action = 'user.email_change' AND entity = ${`user:${userId}`}
  `;

  it('is taken only while their address bounces or marked our mail as spam', async () => {
    expect(await ask()).toBe('not_stopped');
    for (const reason of ['unsubscribe', 'manual']) {
      await stop(reason);
      expect(await ask(), reason).toBe('not_stopped');
    }
    expect(jobs).toEqual([]);
    await db.sql`DELETE FROM suppressions WHERE email_normalized = ${old}`;
    await stop('complaint');
    // The same address in other clothes is no new one.
    expect(await ask(` Moved_${n}+new@Example.com`)).toBe('same_address');
    expect(jobs).toEqual([]);

    const id = await asked(`Fresh_${n}+sp@Example.com`);
    const [message] = await db.sql`SELECT * FROM messages WHERE id = ${id}`;
    expect(message).toMatchObject({
      recipient: `fresh_${n}+sp@example.com`,
      creator_id: creatorId,
      kind: 'service',
      template_id: EMAIL_CHANGE_TEMPLATE_ID,
      created_at: NOW,
    });
    expect(jobs).toEqual([[MESSAGE_SEND_JOB, { messageId: id }]]);
    // Nothing has changed yet.
    expect(await address()).toEqual({ email: old, normalized: old });
    await expect(
      askEmailChange(app, queue, {
        creatorId: randomUUID(),
        email: fresh,
        requestId: 'req_change',
        now: NOW,
      }),
    ).rejects.toThrow('no such creator');
  });

  it('is theirs once they open the link, once, with a record that names no address', async () => {
    await stop('bounce');
    const id = await asked(`fresh_${n}+sp@example.com`);
    expect(await link(id)).toEqual({ state: 'waiting', email: `fresh_${n}+sp@example.com` });
    const both = await atOnce(
      db.sql,
      (tx) => tx`SELECT 1 FROM users WHERE id = ${userId} FOR UPDATE`,
      [() => confirm(id, hours(1)), () => confirm(id, hours(1))],
    );
    expect(both).toEqual(['done', 'done']);
    expect(await address()).toEqual({ email: `fresh_${n}+sp@example.com`, normalized: fresh });
    expect(await link(id, hours(99))).toMatchObject({ state: 'done' });

    const rows = await audit();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actor: 'system:email-change',
      before: { stopped: 'bounce' },
      after: { message: id },
      at: hours(1),
    });
    expect(JSON.stringify(rows)).not.toContain('@');
    // The old address stays stopped, for whoever has it.
    const [stopped] = await db.sql`
      SELECT reason FROM suppressions WHERE email_normalized = ${old}
    `;
    expect(stopped).toEqual({ reason: 'bounce' });
  });

  it('takes nothing but a fresh link of the same account to an address that is free', async () => {
    await stop('bounce');
    const id = await asked();
    const other = await seedCreator(db.sql, `other_${n}`);
    const refused = async (state: string, now = NOW, creator = creatorId) => {
      expect(await link(id, now, creator)).toMatchObject({ state });
      expect(await confirm(id, now, creator)).toBe(state);
      expect(await address()).toMatchObject({ email: old });
    };
    await refused('other_account', NOW, other.creatorId);
    await refused('expired', hours(24));
    // Our emails reach their old address again.
    await db.sql`DELETE FROM suppressions WHERE email_normalized = ${old}`;
    await refused('not_stopped');
    await stop('bounce');
    // Somebody has it already.
    await seedCreator(db.sql, `fresh_${n}`);
    await refused('taken');
    await db.sql`UPDATE users SET deleted_at = now() WHERE email = ${fresh}`;
    // An account that is gone no longer has it, and the last minute still counts.
    expect(await confirm(id, new Date(hours(24).getTime() - 1))).toBe('done');
    expect(await audit()).toHaveLength(1);

    // A link of another kind, or none.
    expect(await link(randomUUID())).toBeNull();
    expect(await confirm(randomUUID())).toBeNull();
    const [message] = await db.sql<{ id: string }[]>`
      INSERT INTO messages (recipient, creator_id, kind, template_id, idempotency_key)
      VALUES (${fresh}, ${creatorId}, 'service', 'account.notice', ${`notice:${randomUUID()}`})
      RETURNING id
    `;
    expect(await link(message?.id ?? '')).toBeNull();
  });

  it('is lost to somebody who signs up with it at the same moment', async () => {
    await stop('bounce');
    const id = await asked();
    const [outcome] = await atOnce(db.sql, (tx) => seedCreator(tx, `fresh_${n}`), [
      () => confirm(id),
    ]);
    expect(outcome).toBe('taken');
    expect(await address()).toMatchObject({ email: old });
    expect(await audit()).toEqual([]);
  });

  it('keeps off what either address had turned off, and all of it after spam', async () => {
    const choices = (email: string) => emailPreferences(app, email);
    await saveCreatorMailChoice(app, creatorId, 'recaps', false, NOW);
    await saveCreatorMailChoice(app, creatorId, 'nudges', true, NOW);
    await db.sql`
      INSERT INTO email_preferences (email_normalized, lead_mail, nudges)
      VALUES (${fresh}, false, false)
    `;
    await stop('bounce');
    expect(await confirm(await asked())).toBe('done');
    expect(await choices(fresh)).toEqual({ lead_mail: false, nudges: false, recaps: false });

    // Nothing turned off: nothing to write down.
    const { creatorId: second } = await seedCreator(db.sql, `second_${n}`);
    creatorId = second;
    await stop('bounce', `second_${n}@example.com`);
    expect(await confirm(await asked(`second_new_${n}@example.com`))).toBe('done');
    const none = await db.sql`
      SELECT 1 FROM email_preferences WHERE email_normalized = ${`second_new_${n}@example.com`}
    `;
    expect(none).toHaveLength(0);

    const { creatorId: third } = await seedCreator(db.sql, `third_${n}`);
    creatorId = third;
    await stop('complaint', `third_${n}@example.com`);
    expect(await confirm(await asked(`third_new_${n}@example.com`))).toBe('done');
    expect(await choices(`third_new_${n}@example.com`)).toEqual({
      lead_mail: false,
      nudges: false,
      recaps: false,
    });
  });
});
