import { randomUUID } from 'node:crypto';

import { sendPolicy } from '@sp/domain';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { issueConsoleInvite } from './console';
import { stopEmails } from './stop-emails';
import { recipientState, saveEmailPreferences, unsubscribeAddress } from './suppressions';
import { atOnce, seedCreator, useMigratedDatabase } from './test-helpers';

/**
 * A founder stops emails to an address for whoever asked them to (plan 3.7, 11.1), as the app role:
 * at every address we have for that person, once, and logged without any address.
 */
describe('emails a founder stops', () => {
  const db = useMigratedDatabase();
  const NOW = new Date('2027-01-08T09:00:00Z');
  const later = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
  let app: postgres.Sql;
  let founderId = '';

  beforeAll(async () => {
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    ({ userId: founderId } = await issueConsoleInvite(db.sql, {
      email: 'ada@example.test',
      now: NOW,
    }));
  });
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });

  const stop = (address: string, now = NOW, reason = 'Asked by reply to be left alone') =>
    stopEmails(app, address, { founderId, reason, now });
  const lead = async (email: string, creatorId: string | null = null): Promise<string> => {
    const [row] = await db.sql<{ id: string }[]>`
      INSERT INTO leads (email, email_normalized, import_batch_id, mx_ok, status, creator_id)
      VALUES (${email}, ${email}, ${randomUUID()}, true,
              ${creatorId ? 'signed_up' : 'in_sequence'}, ${creatorId})
      RETURNING id
    `;
    return row?.id ?? '';
  };
  const signup = async (email: string): Promise<string> => {
    const [row] = await db.sql<{ id: string }[]>`
      INSERT INTO notify_signups (game_id, email, email_normalized, confirm_token_hash,
                                  consent_version, confirmed_at)
      SELECT id, ${email}, ${email}, ${randomUUID().replaceAll('-', '').repeat(2)}, 1, ${NOW}
      FROM games WHERE slug = 'horror'
      RETURNING id
    `;
    return row?.id ?? '';
  };
  const suppression = async (email: string) => {
    const [row] = await db.sql`
      SELECT reason, source, created_at AS at FROM suppressions WHERE email_normalized = ${email}
    `;
    return row ?? null;
  };
  /** What the audit log says of an entity, the newest last. */
  const logged = (entity: string) => db.sql`
    SELECT actor, action, before, after, reason, at FROM audit_log
    WHERE entity = ${entity} ORDER BY at, id
  `;
  const goes = async (kind: 'lead' | 'launch' | 'recap' | 'receipt', email: string) =>
    sendPolicy(kind, await recipientState(app, email, NOW)).send;

  it('do what an unsubscribe does for a lead, and the log names the lead, not the address', async () => {
    const id = await lead('mayaplays@gmail.com');
    // As they wrote it: the rule is about the person's mailbox.
    expect(await stop(' Maya.Plays+hi@Gmail.com ')).toEqual({
      email: 'maya.plays+hi@gmail.com',
      who: 'lead',
      because: 'unsubscribe',
      changed: true,
      others: 0,
    });
    expect(await suppression('mayaplays@gmail.com')).toEqual({
      reason: 'unsubscribe',
      source: `founder:${founderId}`,
      at: NOW,
    });
    const [row] = await db.sql`SELECT status FROM leads WHERE id = ${id}`;
    expect(row?.status).toBe('unsubscribed');
    expect(await goes('lead', 'mayaplays@gmail.com')).toBe(false);
    expect(await goes('receipt', 'mayaplays@gmail.com')).toBe(true);
    expect(await logged(`lead:${id}`)).toEqual([
      {
        actor: `founder:${founderId}`,
        action: 'email.stop',
        before: { stopped: null, on: ['lead_mail', 'nudges', 'recaps'] },
        after: { stopped: 'unsubscribe', on: [], others: 0 },
        reason: 'Asked by reply to be left alone',
        at: NOW,
      },
    ]);
  });

  it('stop at the other addresses of somebody who joined with another one', async () => {
    const { creatorId } = await seedCreator(db.sql, 'joined');
    await lead('joined.private@example.com', creatorId);
    expect(await stop('joined.private@example.com')).toMatchObject({ who: 'lead', others: 1 });
    expect(await goes('recap', 'joined@example.com')).toBe(false);

    const alex = await seedCreator(db.sql, 'alex');
    await lead('alex.private@example.com', alex.creatorId);
    expect(await stop('alex@example.com')).toMatchObject({ who: 'creator', others: 1 });
    expect(await goes('lead', 'alex.private@example.com')).toBe(false);
    expect(await logged(`creator:${alex.creatorId}`)).toHaveLength(1);
  });

  it('take a notify-me address off its lists, and know a buyer', async () => {
    const id = await signup('viewer@example.com');
    expect(await stop('viewer@example.com')).toMatchObject({ who: 'notify_signup', changed: true });
    const [row] = await db.sql`SELECT unsubscribed_at AS at FROM notify_signups WHERE id = ${id}`;
    expect(row?.at).toEqual(NOW);
    expect(await logged(`notify_signup:${id}`)).toMatchObject([
      { before: { on: ['lead_mail', 'nudges', 'recaps', 'launch'] }, after: { on: [] } },
    ]);

    const [buyer] = await db.sql`
      INSERT INTO users (email, email_normalized) VALUES ('buyer@example.com', 'buyer@example.com')
      RETURNING id
    `;
    expect(await stop('buyer@example.com')).toMatchObject({ who: 'user', changed: true });
    expect(await logged(`user:${String(buyer?.id)}`)).toHaveLength(1);
  });

  it('stop a launch email that was asked for after an earlier unsubscribe', async () => {
    await unsubscribeAddress(app, 'back@example.com', { source: 'one_click', now: NOW });
    const id = await signup('back@example.com');
    expect(await goes('launch', 'back@example.com')).toBe(true);
    expect(await stop('back@example.com', later(1))).toMatchObject({ changed: true });
    expect(await goes('launch', 'back@example.com')).toBe(false);
    expect(await logged(`notify_signup:${id}`)).toMatchObject([
      {
        before: { stopped: 'unsubscribe', on: ['launch'] },
        after: { stopped: 'unsubscribe', on: [] },
      },
    ]);
  });

  it('work for an address nobody here has, and then nothing starts for it', async () => {
    expect(await stop('nobody@example.com')).toMatchObject({ who: null, changed: true });
    expect(await goes('lead', 'nobody@example.com')).toBe(false);
    expect(await logged('address:unknown')).toMatchObject([
      { after: { stopped: 'unsubscribe', on: [], others: 0 } },
    ]);
  });

  it('change and log nothing the second time, by one founder or by two at once', async () => {
    const id = await lead('twice@example.com');
    const both = await atOnce(
      db.sql,
      // The row that both of them have to change.
      (tx) => tx`SELECT 1 FROM leads WHERE id = ${id} FOR UPDATE`,
      [() => stop('twice@example.com'), () => stop('twice@example.com', later(1))],
    );
    expect(both.map(({ changed }) => changed).sort()).toEqual([false, true]);
    const first = await suppression('twice@example.com');
    expect(await stop('twice@example.com', later(5))).toEqual({
      email: 'twice@example.com',
      who: 'lead',
      because: 'unsubscribe',
      changed: false,
      others: 0,
    });
    expect(await suppression('twice@example.com')).toEqual(first);
    expect(await logged(`lead:${id}`)).toHaveLength(1);
    const [choice] = await db.sql`
      SELECT updated_at AS at FROM email_preferences WHERE email_normalized = 'twice@example.com'
    `;
    expect(choice?.at, 'when they last asked').toEqual(later(5));

    // What the person turned back on themselves stops again, and is logged again.
    const recaps = { lead_mail: false, nudges: false, recaps: true };
    await saveEmailPreferences(app, 'twice@example.com', recaps, later(10));
    expect(await stop('twice@example.com', later(20))).toMatchObject({ changed: true });
    expect(await goes('recap', 'twice@example.com')).toBe(false);
    expect((await logged(`lead:${id}`))[1]).toMatchObject({
      before: { stopped: 'unsubscribe', on: ['recaps'] },
      after: { stopped: 'unsubscribe', on: [] },
    });
  });

  it('leave a bounce a bounce: nothing goes there, not even a receipt', async () => {
    await db.sql`
      INSERT INTO suppressions (email_normalized, reason, source)
      VALUES ('gone@example.com', 'bounce', 'resend:evt_1')
    `;
    expect(await stop('gone@example.com')).toMatchObject({ because: 'bounce' });
    expect(await suppression('gone@example.com')).toMatchObject({ source: 'resend:evt_1' });
    expect(await goes('receipt', 'gone@example.com')).toBe(false);
  });

  it('are refused for what is no address, and for a reason that holds one', async () => {
    const entries = async () => (await db.sql`SELECT 1 FROM audit_log`).length;
    const before = await entries();
    for (const wrong of ['', 'maya', 'maya@', 'maya@example', 'Maya <maya@example.com>']) {
      await expect(stop(wrong), wrong).rejects.toMatchObject({ code: 'email' });
    }
    await expect(
      stop('careful@example.com', NOW, 'careful@example.com wrote "stop"'),
    ).rejects.toMatchObject({ code: 'reason' });
    expect(await suppression('careful@example.com')).toBeNull();
    expect(await entries()).toBe(before);
    // The log is kept for good, so no address may be in it.
    const [held] = await db.sql`
      SELECT count(*)::int AS n FROM audit_log a WHERE action = 'email.stop' AND a::text LIKE '%@%'
    `;
    expect(held?.n).toBe(0);
  });
});
