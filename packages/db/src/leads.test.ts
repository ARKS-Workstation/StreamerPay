import { randomUUID } from 'node:crypto';

import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  CsvError,
  generateKeyEntry,
  LeadImportError,
  parseKeyring,
  type Keyring,
  type MailDomain,
} from '@sp/domain';

import { closeAccount } from './closing';
import {
  findLeads,
  getLead,
  importLeads,
  knownAddresses,
  leadStatusCounts,
  listLeads,
  previewLeadImport,
  type MailCheck,
  type NewLead,
} from './leads';
import { forgetLeftLeads, hashLeftLeads } from './left-leads';
import { seedCreator, tablesHolding, useMigratedDatabase } from './test-helpers';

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
    const none = { leads: new Set(), creators: new Set(), left: new Set(), suppressed: new Set() };
    expect(await knownAddresses(app, asked, null)).toEqual({
      ...none,
      creators: new Set(['mayaplays@example.com']),
      suppressed: new Set(['gone@example.com']),
    });
    expect(await knownAddresses(app, [], null)).toEqual(none);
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
    expect((await knownAddresses(app, ['ann@example.com'], null)).leads).toEqual(
      new Set(['ann@example.com']),
    );
  });

  it('does not take somebody for new who joined and deleted their account (policy 23.2)', async () => {
    const ring = (version: number) =>
      parseKeyring(
        [version, 1].map((v) => generateKeyEntry(v)).join(','),
        { min: 32, max: 64 },
        'ACCOUNT_HASH_KEYS',
      );
    const keys = ring(2);
    const { userId, creatorId } = await seedCreator(db.sql, 'was_here');
    await importLeads(app, [lead('was_here@example.com')], {
      ...{ id: randomUUID(), actor: 'system:leads-import', file: 'leads.csv', now },
    });
    await db.sql`
      UPDATE leads SET creator_id = ${creatorId}, status = 'signed_up'
      WHERE email_normalized = 'was_here@example.com'
    `;
    await closeAccount(app, { userId, scope: 'account', now });
    const outcomes = async (input: { keys: Keyring | null }) => {
      const text = 'Email\nWas_Here+again@example.com\nnew@example.com\n';
      const { decisions } = await previewLeadImport(app, { text, ...input }, mail);
      return decisions.map(({ outcome }) => outcome);
    };
    // At once, before the worker has hashed the address, and after that.
    expect(await outcomes({ keys })).toEqual(['left', 'new']);
    expect(await hashLeftLeads(app, keys)).toBe(1);
    expect(await hashLeftLeads(app, keys)).toBe(0);
    expect(await tablesHolding(db.sql, ['was_here@example.com'])).toEqual([]);
    expect(await outcomes({ keys })).toEqual(['left', 'new']);
    // Nobody can tell without the key.
    expect(await outcomes({ keys: ring(3) })).toEqual(['new', 'new']);
    expect(await outcomes({ keys: null })).toEqual(['new', 'new']);
    const old = { before: new Date(now.getTime() + 1), limit: 10 };
    expect(await forgetLeftLeads(app, { ...old, before: now })).toBe(0);
    expect(await forgetLeftLeads(app, old)).toBe(1);
    expect(await outcomes({ keys })).toEqual(['new', 'new']);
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

  it('finds leads by their address, name or channel, and shows one on its own', async () => {
    const batch = { id: randomUUID(), actor: 'system:leads-import', file: 'find.csv', now };
    const channel = 'https://www.twitch.tv/nora_plays';
    await importLeads(
      app,
      [
        lead('nora.streams@gmail.com', {
          ...{ emailNormalized: 'norastreams@gmail.com', name: 'Nora Åsberg' },
          ...{ channelUrlHint: channel, formDate: '2026-11-08' },
        }),
        lead('other@find.example', { name: '100% Nora' }),
        lead('under_score@find.example', { name: 'Bo', mxOk: false }),
        lead('underXscore@find.example'.toLowerCase()),
      ],
      batch,
    );
    const found = async (typed: string, limit = 10) =>
      (await findLeads(app, typed, limit)).map((one) => one.email).sort();
    expect(await found('nora')).toEqual(['nora.streams@gmail.com', 'other@find.example']);
    expect(await found('NORA_plays')).toEqual(['nora.streams@gmail.com']);
    expect(await found('Åsberg ')).toEqual(['nora.streams@gmail.com']);
    // An address in full, in another spelling of the same mailbox.
    expect(await found('Nora.St.reams+games@googlemail.com')).toEqual(['nora.streams@gmail.com']);
    // What means something in a pattern is only itself here.
    expect(await found('r_s')).toEqual(['under_score@find.example']);
    expect(await found('0%')).toEqual(['other@find.example']);
    expect(await found('\\')).toEqual([]);
    expect(await found('  ')).toEqual([]);
    // The one whose address it is comes first, however old.
    await importLeads(app, [lead('x.other@find.example')], { ...batch, id: randomUUID() });
    expect((await findLeads(app, 'other@find.example', 1))[0]?.email).toBe('other@find.example');

    const [row] = await findLeads(app, 'nora_plays', 1);
    expect(await getLead(app, row?.id ?? '')).toEqual({
      ...row,
      ...{ email: 'nora.streams@gmail.com', name: 'Nora Åsberg', formDate: '2026-11-08' },
      ...{ status: 'imported', mxOk: true, waveStartsAt: null, createdAt: now },
      ...{ channelUrlHint: channel, creator: null },
    });
    const { creatorId } = await seedCreator(db.sql, 'noraplays');
    await db.sql`
      UPDATE leads SET status = 'signed_up', creator_id = ${creatorId} WHERE id = ${row?.id ?? ''}
    `;
    expect(await getLead(app, row?.id ?? '')).toMatchObject({
      ...{ status: 'signed_up', creator: { id: creatorId, handle: 'noraplays' } },
    });
    for (const id of ['not-an-id', randomUUID()]) expect(await getLead(app, id)).toBeNull();
  });

  it('checks mail within a budget, and takes answers it is given instead of asking', async () => {
    const text = ['Email', 'a@one.example', 'b@two.example', 'c@three.example'].join('\n');
    const asked: string[] = [];
    const check: MailCheck = async (domain) => {
      asked.push(domain);
      return 'ok';
    };
    // One domain allowed: the others are left unchecked, kept, and not passed on as answers.
    const capped = await previewLeadImport(
      app,
      { text, budget: { domains: 1, ms: 60_000 } },
      check,
    );
    expect(asked).toEqual(['one.example']);
    expect(capped.unchecked).toBe(2);
    expect(capped.mail).toEqual({ 'one.example': 'ok' });
    expect(capped.counts.new).toBe(3);
    expect(capped.decisions.map((d) => d.lead?.mxOk)).toEqual([true, false, false]);
    // No time left: nothing is looked up.
    asked.length = 0;
    const late = await previewLeadImport(app, { text, budget: { domains: 10, ms: 0 } }, check);
    expect(asked).toEqual([]);
    expect(late.unchecked).toBe(3);
    // Given answers are used as they are; only the rest is looked up.
    const given = await previewLeadImport(
      app,
      { text, mail: { 'one.example': 'no_mail', 'two.example': 'ok' } },
      check,
    );
    expect(asked).toEqual(['three.example']);
    expect(given.decisions.map((d) => d.outcome)).toEqual(['bad_domain', 'new', 'new']);
    expect(given.mail).toEqual({
      'one.example': 'no_mail',
      'two.example': 'ok',
      'three.example': 'ok',
    });
  });

  it('asks again for a domain whose lookup failed, and never hands such an answer on', async () => {
    const text = ['Email', 'a@one.example', 'b@two.example'].join('\n');
    let dnsUp = false;
    const asked: string[] = [];
    const check: MailCheck = Object.assign(
      async (domain: string): Promise<MailDomain> => {
        asked.push(domain);
        return dnsUp ? 'ok' : 'unknown';
      },
      { dnsWorks: async () => dnsUp },
    );
    const down = await previewLeadImport(app, { text }, check);
    expect(down.dnsDown).toBe(true);
    expect(down.mail).toEqual({});
    dnsUp = true;
    // Even an "unknown" sent back is asked again.
    const up = await previewLeadImport(app, { text, mail: { 'one.example': 'unknown' } }, check);
    expect(asked).toEqual(['one.example', 'two.example', 'one.example', 'two.example']);
    expect(up.dnsDown).toBe(false);
    expect(up.decisions.map((d) => d.lead?.mxOk)).toEqual([true, true]);
    expect(up.mail).toEqual({ 'one.example': 'ok', 'two.example': 'ok' });
  });

  it('refuses a file with more rows than allowed before looking anything up', async () => {
    const text = ['Email', 'a@one.example', 'b@two.example', 'c@three.example'].join('\n');
    let asked = 0;
    const check: MailCheck = async () => {
      asked += 1;
      return 'ok';
    };
    await expect(previewLeadImport(app, { text, maxRows: 2 }, check)).rejects.toMatchObject({
      problem: 'too_many_rows',
      message: 'The file has 3 rows: up to 2 go in at a time. Split it, and import each part.',
    });
    expect(asked).toBe(0);
    await expect(previewLeadImport(app, { text, maxRows: 3 }, check)).resolves.toBeTruthy();
  });

  it('ignores a page cursor that is not a lead ID', async () => {
    for (const before of ['0'.repeat(36), '-'.repeat(36), 'not-an-id']) {
      await expect(listLeads(app, { before, limit: 1 })).resolves.toHaveLength(1);
    }
  });
});
