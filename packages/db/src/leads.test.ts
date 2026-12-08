import { randomUUID } from 'node:crypto';

import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { importLeads, knownAddresses, type NewLead } from './leads';
import { seedCreator, useMigratedDatabase } from './test-helpers';

describe('importing leads (plan 11.1, T28)', () => {
  const db = useMigratedDatabase();
  let app: postgres.Sql;
  const now = new Date('2027-01-10T09:00:00Z');

  beforeAll(async () => {
    app = postgres(db.url, {
      prepare: false,
      max: 2,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    await seedCreator(db.sql, 'mayaplays');
    await db.sql`
      INSERT INTO suppressions (email_normalized, reason, source)
      VALUES ('gone@example.com', 'unsubscribe', 'unsubscribe_link')
    `;
  });

  afterAll(async () => {
    await app.end({ timeout: 5 });
  });

  const lead = (email: string, extra: Partial<NewLead> = {}): NewLead => ({
    email,
    emailNormalized: email,
    name: null,
    formDate: null,
    channelUrlHint: null,
    mxOk: true,
    ...extra,
  });

  it('knows which addresses are creators and suppressed, and later which are leads', async () => {
    const asked = ['mayaplays@example.com', 'gone@example.com', 'fresh@example.com'];
    expect(await knownAddresses(app, asked)).toEqual({
      leads: new Set(),
      creators: new Set(['mayaplays@example.com']),
      suppressed: new Set(['gone@example.com']),
    });
    expect(await knownAddresses(app, [])).toEqual({
      leads: new Set(),
      creators: new Set(),
      suppressed: new Set(),
    });
  });

  it('stores each lead with one lead.imported event and audits the batch, once', async () => {
    const batch = { id: randomUUID(), actor: 'system:leads-import', file: 'leads.csv', now };
    const rows = [
      lead('ann@example.com', {
        name: 'Ann',
        formDate: '2026-11-08',
        channelUrlHint: 'https://twitch.tv/ann_plays',
      }),
      lead('bo@slow.example', { mxOk: false }),
    ];
    expect(await importLeads(app, rows, batch)).toBe(2);
    const stored = await db.sql<
      {
        email: string;
        name: string | null;
        form_date: string | null;
        channel_url_hint: string | null;
        mx_ok: boolean;
        status: string;
      }[]
    >`
      SELECT email, name, form_date::text, channel_url_hint, mx_ok, status FROM leads
      WHERE import_batch_id = ${batch.id} ORDER BY email
    `;
    expect(stored).toEqual([
      {
        email: 'ann@example.com',
        name: 'Ann',
        form_date: '2026-11-08',
        channel_url_hint: 'https://twitch.tv/ann_plays',
        mx_ok: true,
        status: 'imported',
      },
      {
        email: 'bo@slow.example',
        name: null,
        form_date: null,
        channel_url_hint: null,
        mx_ok: false,
        status: 'imported',
      },
    ]);
    const [{ events } = { events: '0' }] = await db.sql<{ events: string }[]>`
      SELECT count(*)::text AS events FROM funnel_events f JOIN leads l ON l.id = f.subject_id
      WHERE l.import_batch_id = ${batch.id} AND f.event = 'lead.imported' AND f.source = 'csv_import'
    `;
    expect(events).toBe('2');
    const audit = await db.sql<{ after: unknown }[]>`
      SELECT after FROM audit_log WHERE entity = ${`lead_import:${batch.id}`}
    `;
    expect(audit).toEqual([{ after: { file: 'leads.csv', imported: 2 } }]);

    // The same rows again: nothing new, no event, no audit row.
    const again = { ...batch, id: randomUUID() };
    expect(await importLeads(app, rows, again)).toBe(0);
    expect(
      (await db.sql`SELECT 1 FROM audit_log WHERE entity = ${`lead_import:${again.id}`}`).length,
    ).toBe(0);
    expect((await knownAddresses(app, ['ann@example.com'])).leads).toEqual(
      new Set(['ann@example.com']),
    );
  });
});
