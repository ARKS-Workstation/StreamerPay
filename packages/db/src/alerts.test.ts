import { describe, expect, it } from 'vitest';

import { createAlerter, founderAlertRecipients, type Incident } from './alerts';
import { issueConsoleInvite } from './console';
import { asApp, useMigratedDatabase } from './test-helpers';

describe('founder alerts (plan 3.8)', () => {
  const db = useMigratedDatabase();

  it('alerts once per incident, retries a failed notification, and alerts again after it clears', async () => {
    const told: Incident[] = [];
    let failNext = false;
    let now = new Date('2027-11-01T09:00:00Z');
    const alerter = createAlerter(
      db.sql,
      async (incident) => {
        if (failNext) {
          failNext = false;
          throw new Error('mail is down');
        }
        told.push(incident);
      },
      { clock: () => now },
    );
    const alert = {
      key: 'queue_stalled:resend-event',
      title: 'Queue stalled',
      detail: { waiting: 3 },
    };

    expect(await alerter.raise(alert)).toMatchObject({ opened: true, notified: true });
    now = new Date('2027-11-01T09:01:00Z');
    expect(await alerter.raise({ ...alert, detail: { waiting: 5 } })).toMatchObject({
      opened: false,
      notified: false,
      incident: { detail: { waiting: 5 }, lastSeenAt: now },
    });
    expect(told).toHaveLength(1);

    expect(await alerter.clear(alert.key)).toBe(true);
    expect(await alerter.clear(alert.key)).toBe(false);
    expect(await alerter.open(['queue_stalled:'])).toEqual([]);

    // The same condition later is a new incident: told again, even if the first try fails.
    failNext = true;
    await expect(alerter.raise(alert)).rejects.toThrow('mail is down');
    expect(await alerter.raise(alert)).toMatchObject({ opened: false, notified: true });
    expect(told).toHaveLength(2);
    expect(told[1]?.id).not.toBe(told[0]?.id);
    expect((await alerter.open(['queue_stalled:', 'db_'])).map((i) => i.key)).toEqual([
      'queue_stalled:resend-event',
    ]);
  });

  it('keeps incidents append-only for the application', async () => {
    const alerter = createAlerter(db.sql, async () => undefined);
    const { incident } = await alerter.raise({ key: 'db_connections', title: 'Connections high' });
    await expect(
      asApp(
        db.sql,
        (tx) => tx`UPDATE alert_incidents SET notified_at = NULL WHERE id = ${incident.id}`,
      ),
    ).rejects.toThrow(/notified once/);
    await expect(
      asApp(db.sql, (tx) => tx`UPDATE alert_incidents SET key = 'other' WHERE id = ${incident.id}`),
    ).rejects.toThrow(/permission denied/);
    await expect(asApp(db.sql, (tx) => tx`DELETE FROM alert_incidents`)).rejects.toThrow(
      /permission denied/,
    );
    await alerter.clear('db_connections');
    await expect(
      db.sql`UPDATE alert_incidents SET cleared_at = NULL WHERE id = ${incident.id}`,
    ).rejects.toThrow(/does not change/);
    await expect(alerter.raise({ key: 'Bad Key', title: 'x' })).rejects.toThrow(
      /alert_incidents_key_check/,
    );
  });

  it('sends alerts to every live founder', async () => {
    const a = await issueConsoleInvite(db.sql, { email: 'a.owner@example.test', now: new Date() });
    await issueConsoleInvite(db.sql, { email: 'b.owner@example.test', now: new Date() });
    expect(await founderAlertRecipients(db.sql)).toEqual([
      'a.owner@example.test',
      'b.owner@example.test',
    ]);
    await db.sql`UPDATE users SET deleted_at = now() WHERE id = ${a.userId}`;
    expect(await founderAlertRecipients(db.sql)).toEqual(['b.owner@example.test']);
  });
});
