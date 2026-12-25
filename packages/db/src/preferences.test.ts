import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { recipientState, saveEmailPreferences, unsubscribeAddress } from './suppressions';
import { useMigratedDatabase } from './test-helpers';

describe('unsubscribes and email preferences (plan 3.7, 11.2)', () => {
  const db = useMigratedDatabase();
  let app: postgres.Sql;
  const now = new Date('2027-02-01T10:00:00Z');

  beforeAll(async () => {
    app = postgres(db.url, {
      prepare: false,
      max: 2,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    await db.sql`
      INSERT INTO leads (email, email_normalized, import_batch_id, mx_ok, status)
      VALUES ('maya.plays@gmail.com', 'mayaplays@gmail.com', gen_random_uuid(), true, 'in_sequence')
    `;
  });

  afterAll(async () => {
    await app.end({ timeout: 5 });
  });

  it('starts with no suppression and every switch at its default', async () => {
    expect(await recipientState(app, 'fresh@example.com')).toEqual({
      suppression: null,
      preferences: { lead_mail: null, nudges: null, recaps: null },
      paused: false,
      unsubscribedAt: null,
      onLaunchList: false,
    });
    expect((await recipientState(app, 'not an address')).suppression).toBe('manual');
  });

  it('unsubscribes: a suppression, every switch off, the lead stopped, by normalized address', async () => {
    await unsubscribeAddress(app, 'Maya.Plays+news@gmail.com', { source: 'one_click', now });
    expect(await recipientState(app, 'mayaplays@gmail.com')).toEqual({
      suppression: 'unsubscribe',
      preferences: { lead_mail: false, nudges: false, recaps: false },
      paused: false,
      unsubscribedAt: now,
      onLaunchList: false,
    });
    const [lead] = await db.sql<{ status: string }[]>`
      SELECT status FROM leads WHERE email_normalized = 'mayaplays@gmail.com'
    `;
    expect(lead?.status).toBe('unsubscribed');
    const [row] = await db.sql<{ source: string }[]>`
      SELECT source FROM suppressions WHERE email_normalized = 'mayaplays@gmail.com'
    `;
    expect(row?.source).toBe('one_click');
    // Twice changes nothing more, except when we were last told.
    const later = new Date(now.getTime() + 3_600_000);
    await unsubscribeAddress(app, 'mayaplays@gmail.com', {
      source: 'unsubscribe_link',
      now: later,
    });
    expect(await recipientState(app, 'mayaplays@gmail.com')).toMatchObject({
      suppression: 'unsubscribe',
      unsubscribedAt: later,
    });
  });

  it('keeps a stricter suppression', async () => {
    await db.sql`
      INSERT INTO suppressions (email_normalized, reason, source)
      VALUES ('bounced@example.com', 'bounce', 'resend:evt_9')
    `;
    await unsubscribeAddress(app, 'bounced@example.com', { source: 'one_click', now });
    expect(await recipientState(app, 'bounced@example.com')).toMatchObject({
      suppression: 'bounce',
      unsubscribedAt: null,
    });
  });

  it('saves the switches, and the suppression stays as the record', async () => {
    await saveEmailPreferences(
      app,
      'mayaplays@gmail.com',
      { lead_mail: false, nudges: false, recaps: true },
      now,
    );
    expect(await recipientState(app, 'maya.plays@gmail.com')).toEqual({
      suppression: 'unsubscribe',
      preferences: { lead_mail: false, nudges: false, recaps: true },
      paused: false,
      // They want some of it again, so the last thing they said is no stop.
      unsubscribedAt: now,
      onLaunchList: false,
    });
    // The application cannot delete a choice, nor forget an unsubscribe.
    await expect(app`DELETE FROM email_preferences`).rejects.toThrow(/permission denied/);
    await expect(app`DELETE FROM suppressions`).rejects.toThrow(/an unsubscribe never/);
  });
});
