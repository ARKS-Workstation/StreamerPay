import { describe, expect, it } from 'vitest';

import { applyResendEvent, pruneProviderEvents, storeProviderEvent } from './provider-events';
import { asApp, useMigratedDatabase } from './test-helpers';

describe('stored webhook events and stricter suppressions (plan 3.3, 3.7)', () => {
  const db = useMigratedDatabase();
  const payload = { type: 'email.bounced', data: { to: ['x@example.test'] } };

  it('stores an event once, keeps it as received and processed once', async () => {
    const now = new Date('2027-10-01T09:00:00Z');
    const event = {
      provider: 'resend' as const,
      eventId: 'msg_once',
      type: 'email.bounced',
      payload,
      now,
    };
    expect(await storeProviderEvent(db.sql, event)).toBe(true);
    expect(await storeProviderEvent(db.sql, event)).toBe(false);
    // Emptied once processed at the most (0050), and otherwise as received.
    await expect(
      asApp(
        db.sql,
        (tx) => tx`UPDATE provider_events SET payload = '{}' WHERE event_id = 'msg_once'`,
      ),
    ).rejects.toThrow(/only ever emptied, once its event is processed/);
    // The worker prunes as the application role (inside asApp, rolled back).
    await expect(
      asApp(db.sql, (tx) => tx`DELETE FROM provider_events WHERE event_id = 'msg_once'`),
    ).resolves.toHaveLength(0);
    await applyResendEvent(db.sql, 'msg_once', () => null, now);
    await expect(
      db.sql`UPDATE provider_events SET processed_at = NULL WHERE event_id = 'msg_once'`,
    ).rejects.toThrow(/stays processed/);
    expect(await applyResendEvent(db.sql, 'msg_missing', () => null, now)).toEqual({
      status: 'missing',
    });
    await expect(
      storeProviderEvent(db.sql, { ...event, eventId: 'bad id with spaces' }),
    ).rejects.toThrow(/provider_events_event_id_check/);
  });

  it('only ever makes a suppression stricter', async () => {
    await db.sql`
      INSERT INTO suppressions (email_normalized, reason, source)
      VALUES ('soft@example.test', 'unsubscribe', 'unsubscribe_link'),
             ('hard@example.test', 'bounce', 'resend:msg_old')
    `;
    await asApp(db.sql, async (tx) => {
      await tx`UPDATE suppressions SET reason = 'complaint', source = 'resend:x' WHERE email_normalized = 'soft@example.test'`;
    });
    for (const change of [
      db.sql`UPDATE suppressions SET reason = 'unsubscribe' WHERE email_normalized = 'hard@example.test'`,
      db.sql`UPDATE suppressions SET reason = 'complaint' WHERE email_normalized = 'hard@example.test'`,
      db.sql`UPDATE suppressions SET source = 'other' WHERE email_normalized = 'hard@example.test'`,
    ]) {
      await expect(change).rejects.toThrow(/only moves from unsubscribe/);
    }
    await expect(
      asApp(
        db.sql,
        (tx) => tx`DELETE FROM suppressions WHERE email_normalized = 'hard@example.test'`,
      ),
    ).rejects.toThrow(/lifted only on record/);

    // A bounce for an address already bounced keeps the first record.
    await storeProviderEvent(db.sql, {
      provider: 'resend',
      eventId: 'msg_second_bounce',
      type: 'email.bounced',
      payload,
      now: new Date(),
    });
    await applyResendEvent(db.sql, 'msg_second_bounce', () => ({
      reason: 'bounce',
      recipients: ['hard@example.test', 'not an address'],
      emailId: null,
    }));
    const [hard] = await db.sql<{ source: string }[]>`
      SELECT source FROM suppressions WHERE email_normalized = 'hard@example.test'
    `;
    expect(hard?.source).toBe('resend:msg_old');
  });

  it('records what an email led to once, however often it is told, and names nobody', async () => {
    const at = new Date('2027-10-02T09:00:00Z');
    for (const eventId of ['msg_harm_1', 'msg_harm_2']) {
      await storeProviderEvent(db.sql, {
        provider: 'resend',
        eventId,
        type: 'email.complained',
        payload,
        now: at,
      });
      await applyResendEvent(
        db.sql,
        eventId,
        () => ({ reason: 'complaint', recipients: ['x@example.test'], emailId: 're_harm' }),
        at,
      );
    }
    expect(await db.sql`SELECT * FROM email_harm WHERE provider_id = 're_harm'`).toEqual([
      { provider_id: 're_harm', reason: 'complaint', at },
    ]);
    // It is a record: the application never takes one back.
    await expect(asApp(db.sql, (tx) => tx`DELETE FROM email_harm`)).rejects.toThrow(
      /permission denied/,
    );
    await expect(asApp(db.sql, (tx) => tx`UPDATE email_harm SET at = now()`)).rejects.toThrow(
      /permission denied/,
    );
  });

  it('deletes processed events after 90 days, never unprocessed ones', async () => {
    const old = new Date('2027-01-01T00:00:00Z');
    for (const eventId of ['msg_old_done', 'msg_old_pending']) {
      await storeProviderEvent(db.sql, {
        provider: 'resend',
        eventId,
        type: 'email.bounced',
        payload,
        now: old,
      });
    }
    await applyResendEvent(db.sql, 'msg_old_done', () => null, old);
    expect(
      await pruneProviderEvents(db.sql, new Date('2027-04-15T00:00:00Z')),
    ).toBeGreaterThanOrEqual(1);
    const left = await db.sql<{ event_id: string }[]>`
      SELECT event_id FROM provider_events WHERE event_id LIKE 'msg_old%'
    `;
    expect(left.map((r) => r.event_id)).toEqual(['msg_old_pending']);
  });
});
