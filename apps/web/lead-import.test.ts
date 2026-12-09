import { readFileSync } from 'node:fs';

import {
  createSessionStore,
  issueConsoleInvite,
  migrate,
  type MailCheck,
  type RateLimiter,
  type SessionStore,
} from '@sp/db';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { leadImportRoutes, type PreviewAnswer } from './lib/lead-import';

const ORIGIN = 'https://streamerpay.example';
const allowAll: RateLimiter = { check: async () => ({ allowed: true }) };
const FIXTURE = readFileSync(
  new URL('../../tools/leads-import/fixtures/leads.csv', import.meta.url),
  'utf8',
);

/**
 * The console's lead import (plan 11.1, 14.2 Leads, design 7.2) on a real database as the app
 * role: the founder's preview shows every row's outcome and writes nothing, the columns can be
 * chosen, an unreadable file says where, and the import is audited and refused when the file's
 * new leads changed since the preview; anyone else is refused.
 */
describe('lead import routes (plan 11.1, 14.2)', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  let sessions: SessionStore;
  let founderCookie = '';
  let founderId = '';
  let buyerCookie = '';
  const NOW = new Date('2027-01-04T09:00:00Z');
  const asked: string[] = [];
  const mail: MailCheck = Object.assign(
    async (domain: string) => {
      asked.push(domain);
      if (domain === 'nomail.example') return 'no_mail' as const;
      return domain === 'slowdns.example' ? ('unknown' as const) : ('ok' as const);
    },
    { dnsWorks: async () => true },
  );
  const routes = () =>
    leadImportRoutes(() => ({
      sql: app,
      sessions,
      limiter: allowAll,
      origin: ORIGIN,
      env: { TRUSTED_PROXY_HEADER: undefined },
      clock: () => NOW,
      mail,
    }));
  const post = (path: string, body: unknown, cookie = founderCookie) =>
    new Request(`${ORIGIN}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify(body),
    });

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    sessions = createSessionStore(app);
    const invite = await issueConsoleInvite(db.sql, { email: 'owner@example.test', now: NOW });
    founderId = invite.userId;
    founderCookie = `__Host-sp_session=${(await sessions.signIn({ userId: founderId, method: 'passkey' })).token}`;
    const [buyer] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES ('buyer@example.test', 'buyer@example.test')
      RETURNING id
    `;
    buyerCookie = `__Host-sp_session=${(await sessions.signIn({ userId: buyer?.id ?? '', method: 'email_code' })).token}`;
    // What the fixture expects the database to hold: a creator, a suppression, an earlier lead.
    const [creator] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized)
      VALUES ('creatorstreams@example.com', 'creatorstreams@example.com') RETURNING id
    `;
    await db.sql`INSERT INTO creators (user_id, handle) VALUES (${creator?.id ?? ''}, 'creatorstreams')`;
    await db.sql`
      INSERT INTO suppressions (email_normalized, reason, source)
      VALUES ('gone@example.com', 'complaint', 'resend:evt_1')
    `;
    await db.sql`
      INSERT INTO leads (email, email_normalized, import_batch_id, mx_ok)
      VALUES ('oldlead@example.com', 'oldlead@example.com', gen_random_uuid(), true)
    `;
  }, DATABASE_HOOK_TIMEOUT_MS);

  afterAll(async () => {
    await app.end({ timeout: 5 });
  });

  it('previews a file for a founder: tiles, the columns found, the rows not imported', async () => {
    const response = await routes().preview(
      post('/console/api/leads/preview', { text: FIXTURE, file: 'leads.csv' }),
    );
    expect(response.status).toBe(200);
    const preview = (await response.json()) as PreviewAnswer;
    expect(preview.header).toEqual([
      'Timestamp',
      'Your name',
      'Email Address',
      'Channel',
      'Comments',
    ]);
    expect(preview.columns).toMatchObject({
      email: 'Email Address',
      name: 'Your name',
      formDate: 'Timestamp',
      channelUrl: 'Channel',
      notes: 'Comments',
    });
    expect(preview.tiles.map((t) => [t.key, t.count])).toEqual([
      ['new', 4],
      ['duplicate', 3],
      ['bad_domain', 1],
      ['suppressed', 1],
      ['no_address', 2],
    ]);
    expect(preview.newLeads).toBe(4);
    expect(preview.tiles.reduce((sum, t) => sum + t.count, 0)).toBe(11);
    expect(preview.rows.find((r) => r.email === 'someone@nomail.example')).toMatchObject({
      line: 11, // Ash's comment spans two lines of the file
      outcome: 'bad_domain',
    });
    // Imported with a note: the date read as US order, and the channel that is not a channel.
    expect(preview.rows.filter((r) => r.outcome === 'new').map((r) => r.email)).toContain(
      'ash@example.com',
    );
    // Nothing is written by a preview, and each domain's mail is checked once.
    expect(await db.sql`SELECT 1 FROM leads WHERE email <> 'oldlead@example.com'`).toHaveLength(0);
    expect(asked).toHaveLength(new Set(asked).size);
  });

  it('reads the columns the founder picks, and says where a file cannot be read', async () => {
    const response = await routes().preview(
      post('/console/api/leads/preview', {
        text: FIXTURE,
        file: 'leads.csv',
        columns: { name: null, channelUrl: null },
        dateOrder: 'mdy',
      }),
    );
    expect(response.status).toBe(200);
    const preview = (await response.json()) as PreviewAnswer;
    expect(preview.columns.name).toBeUndefined();
    expect(preview.columns.channelUrl).toBeUndefined();

    const broken = await routes().preview(
      post('/console/api/leads/preview', { text: 'Email\n"open', file: 'broken.csv' }),
    );
    expect(broken.status).toBe(422);
    expect(await broken.json()).toMatchObject({
      error: { code: 'unreadable_file', message: expect.stringMatching(/line 2/i) },
    });
    const noEmail = await routes().preview(
      post('/console/api/leads/preview', { text: 'Name,Phone\nBea,1', file: 'x.csv' }),
    );
    expect(noEmail.status).toBe(422);
    const missing = await routes().preview(
      post('/console/api/leads/preview', {
        text: FIXTURE,
        file: 'leads.csv',
        columns: { email: 'Mail' },
      }),
    );
    expect(missing.status).toBe(422);
    const malformed = await routes().preview(post('/console/api/leads/preview', { text: '' }));
    expect(malformed.status).toBe(400);
  });

  it('imports the new leads, audited as the founder, and refuses when they changed', async () => {
    const body = { text: FIXTURE, file: 'leads.csv' };
    const preview = (await (
      await routes().preview(post('/console/api/leads/preview', body))
    ).json()) as PreviewAnswer;
    const stale = await routes().import(
      post('/console/api/leads/import', { ...body, expectNew: preview.newLeads + 1 }),
    );
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: { code: 'changed' } });
    expect(await db.sql`SELECT 1 FROM leads WHERE email <> 'oldlead@example.com'`).toHaveLength(0);

    const response = await routes().import(
      post('/console/api/leads/import', { ...body, expectNew: preview.newLeads }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ imported: preview.newLeads });
    const [audit] = await db.sql<{ actor: string; action: string }[]>`
      SELECT actor, action FROM audit_log WHERE action = 'lead.import'
    `;
    expect(audit).toEqual({ actor: `founder:${founderId}`, action: 'lead.import' });

    // The same file again has nothing new: the count the founder saw no longer holds.
    const again = await routes().import(
      post('/console/api/leads/import', { ...body, expectNew: preview.newLeads }),
    );
    expect(again.status).toBe(409);
    expect(await db.sql`SELECT 1 FROM leads WHERE email <> 'oldlead@example.com'`).toHaveLength(
      preview.newLeads,
    );
  });

  it('refuses anyone who is not a founder', async () => {
    const body = { text: FIXTURE, file: 'leads.csv' };
    for (const cookie of [buyerCookie, '']) {
      const preview = await routes().preview(post('/console/api/leads/preview', body, cookie));
      expect([401, 403]).toContain(preview.status);
      const imported = await routes().import(
        post('/console/api/leads/import', { ...body, expectNew: 4 }, cookie),
      );
      expect([401, 403]).toContain(imported.status);
    }
  });
});
