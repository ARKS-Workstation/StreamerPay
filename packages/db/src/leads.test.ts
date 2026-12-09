import { randomUUID } from 'node:crypto';

import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { CsvError, LeadImportError, type MailDomain } from '@sp/domain';

import {
  importLeads,
  knownAddresses,
  leadStatusCounts,
  listLeads,
  previewLeadImport,
  type MailCheck,
  type NewLead,
} from './leads';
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

  const mail: MailCheck = Object.assign(
    async (domain: string): Promise<MailDomain> => (domain === 'nomail.example' ? 'no_mail' : 'ok'),
    { dnsWorks: async () => true },
  );

  it('previews a file: its header, the columns it found, every outcome, nothing written', async () => {
    const text = [
      'Submitted,Who,E-mail,Link,Comment',
      '2026-11-08,Bea,bea@example.com,twitch.tv/bea,',
      '2026-11-09,Cy,cy@nomail.example,,',
      '2026-11-09,Bea again,bea@example.com,,',
      ',,not-an-address,,',
    ].join('\n');
    const preview = await previewLeadImport(app, { text }, mail);
    expect(preview.header).toEqual(['Submitted', 'Who', 'E-mail', 'Link', 'Comment']);
    // "Who" is no name it knows, so the founder picks it; a link column can be left out too.
    expect(preview.mapping).toEqual({
      email: 'E-mail',
      formDate: 'Submitted',
      channelUrl: 'Link',
      notes: 'Comment',
    });
    expect(preview.decisions[0]?.lead?.name).toBeNull();
    expect(preview.decisions.map((d) => d.outcome)).toEqual([
      'new',
      'bad_domain',
      'duplicate_in_file',
      'bad_syntax',
    ]);
    expect(preview.counts.new).toBe(1);
    expect(await db.sql`SELECT 1 FROM leads WHERE email = 'bea@example.com'`).toHaveLength(0);
    const mapped = await previewLeadImport(
      app,
      { text, overrides: { name: 'Who', channelUrl: null } },
      mail,
    );
    expect(mapped.mapping.name).toBe('Who');
    expect(mapped.mapping.channelUrl).toBeUndefined();
    expect(mapped.decisions[0]?.lead?.name).toBe('Bea');
    expect(mapped.decisions[0]?.lead?.channelUrlHint).toBeNull();
    // A file it cannot read says where.
    await expect(previewLeadImport(app, { text: 'a,b\n"open' }, mail)).rejects.toBeInstanceOf(
      CsvError,
    );
    await expect(
      previewLeadImport(app, { text: 'Name,Phone\nBea,1' }, mail),
    ).rejects.toBeInstanceOf(LeadImportError);
  });

  it('lists leads newest first with their status, filters by status and pages', async () => {
    const batch = { id: randomUUID(), actor: 'system:leads-import', file: 'list.csv' };
    const names = ['list1', 'list2', 'list3'];
    for (const [i, name] of names.entries()) {
      await importLeads(app, [lead(`${name}@example.com`)], {
        ...batch,
        id: randomUUID(),
        now: new Date(Date.UTC(2027, 1, 1 + i)),
      });
    }
    await db.sql`UPDATE leads SET status = 'bounced' WHERE email = 'list2@example.com'`;
    const all = await listLeads(app, { limit: 2 });
    expect(all.map((l) => l.email)).toEqual(['list3@example.com', 'list2@example.com']);
    const next = await listLeads(app, { limit: 2, before: all[1]?.id ?? '' });
    expect(next[0]?.email).toBe('list1@example.com');
    const bounced = await listLeads(app, { status: 'bounced', limit: 10 });
    expect(bounced.map((l) => [l.email, l.status, l.waveStartsAt])).toEqual([
      ['list2@example.com', 'bounced', null],
    ]);
    const counts = await leadStatusCounts(app);
    expect(counts.bounced).toBe(1);
    expect(counts.not_a_streamer).toBe(0);
  });
});
