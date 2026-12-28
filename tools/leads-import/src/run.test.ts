import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { hashLeftLeads, migrate } from '@sp/db';
import { generateKeyEntry, parseKeyring, type MailDomain } from '@sp/domain';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { runLeadImport } from './run';

const FIXTURE = join(import.meta.dirname, '..', 'fixtures', 'leads.csv');
/** With one more: somebody who joined, and has deleted their account since. */
const text = `${readFileSync(FIXTURE, 'utf8')}2026-11-14,Left us,left@example.com,,\n`;
const keys = parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'ACCOUNT_HASH_KEYS');

/** The mail check, as a resolver would answer it for the fixture's domains. */
const MAIL: Record<string, MailDomain> = {
  'gmail.com': 'ok',
  'example.com': 'ok',
  'nomail.example': 'no_mail',
  'slowdns.example': 'unknown',
};

describe('pnpm leads:import (plan 11.1, T28)', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  const looked: string[] = [];
  const checkDomain = async (domain: string) => {
    looked.push(domain);
    return MAIL[domain] ?? 'ok';
  };
  const now = new Date('2027-01-10T09:00:00Z');

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      prepare: false,
      max: 2,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    // What the database already holds: a creator, a suppression, a lead from an earlier import, and
    // the hashed address of somebody who left.
    await db.sql`INSERT INTO left_leads (address, left_at) VALUES ('left@example.com', ${now})`;
    await hashLeftLeads(db.sql, keys);
    const [user] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized)
      VALUES ('creatorstreams@example.com', 'creatorstreams@example.com') RETURNING id
    `;
    await db.sql`INSERT INTO creators (user_id, handle) VALUES (${user?.id ?? ''}, 'creatorstreams')`;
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

  const leadCount = async () =>
    Number((await db.sql<{ n: string }[]>`SELECT count(*)::text AS n FROM leads`)[0]?.n);

  it('dry run: counts every outcome, names every rejected row and its reason, writes nothing', async () => {
    const before = await leadCount();
    const result = await runLeadImport({
      text,
      file: 'leads.csv',
      mode: 'dry-run',
      sql: app,
      checkDomain,
      keys,
      now,
    });
    expect(result.counts).toEqual({
      new: 4,
      missing_email: 1,
      bad_syntax: 1,
      duplicate_in_file: 1,
      already_a_lead: 1,
      already_a_creator: 1,
      left: 1,
      suppressed: 1,
      bad_domain: 1,
    });
    // Every rejection reason is in the fixture.
    for (const [outcome, count] of Object.entries(result.counts)) {
      expect({ outcome, covered: count > 0 }).toEqual({ outcome, covered: true });
    }
    await expect(result.report).toMatchFileSnapshot('./__snapshots__/dry-run.txt');
    expect(result.imported).toBe(0);
    expect(await leadCount()).toBe(before);
    // One lookup per domain, none for rows that failed their own checks.
    expect([...looked].sort()).toEqual([
      'example.com',
      'gmail.com',
      'nomail.example',
      'slowdns.example',
    ]);
  });

  it('commit: writes the new leads, normalized, each with one lead.imported event', async () => {
    const result = await runLeadImport({
      text,
      file: 'leads.csv',
      mode: 'commit',
      sql: app,
      checkDomain,
      keys,
      now,
    });
    expect(result.imported).toBe(4);
    expect(result.report).toContain('Imported 4 new leads.');
    const leads = await db.sql<
      {
        email: string;
        email_normalized: string;
        name: string | null;
        form_date: string | null;
        channel_url_hint: string | null;
        mx_ok: boolean;
        events: string;
      }[]
    >`
      SELECT l.email, l.email_normalized, l.name, l.form_date::text, l.channel_url_hint, l.mx_ok,
             (SELECT count(*) FROM funnel_events f
              WHERE f.subject_id = l.id AND f.event = 'lead.imported')::text AS events
      FROM leads l WHERE l.email <> 'oldlead@example.com' ORDER BY l.email
    `;
    expect(leads).toEqual([
      {
        email: 'ash@example.com',
        email_normalized: 'ash@example.com',
        name: 'Ash, the cozy one',
        form_date: '2026-11-09',
        channel_url_hint: 'https://youtube.com/@AshCozy',
        mx_ok: true,
        events: '1',
      },
      {
        email: 'kim@slowdns.example',
        email_normalized: 'kim@slowdns.example',
        name: 'Slow DNS',
        form_date: '2026-11-13',
        channel_url_hint: 'https://www.youtube.com/channel/UC1234567890abcdefghijkl',
        mx_ok: false,
        events: '1',
      },
      {
        email: 'lee@example.com',
        email_normalized: 'lee@example.com',
        name: 'US date',
        form_date: null,
        channel_url_hint: null,
        mx_ok: true,
        events: '1',
      },
      {
        email: 'maya.plays@gmail.com',
        email_normalized: 'mayaplays@gmail.com',
        name: 'Maya',
        form_date: '2026-11-08',
        channel_url_hint: 'https://twitch.tv/maya_plays',
        mx_ok: true,
        events: '1',
      },
    ]);
  });

  it('running the same file again changes nothing', async () => {
    const before = await leadCount();
    const result = await runLeadImport({
      text,
      file: 'leads.csv',
      mode: 'commit',
      sql: app,
      checkDomain,
      keys,
      now,
    });
    expect(result.imported).toBe(0);
    expect(result.counts.new).toBe(0);
    expect(result.counts.already_a_lead).toBe(5);
    expect(await leadCount()).toBe(before);
    expect(result.report).toContain('Imported 0 new leads.');
  });

  it('says so, and keeps new leads unchecked, when DNS gives no answer', async () => {
    const result = await runLeadImport({
      text: 'email\nfresh.person@example.org\n',
      file: 'offline.csv',
      mode: 'dry-run',
      sql: app,
      checkDomain: async () => 'unknown',
      dnsWorks: async () => false,
    });
    expect(result.report).toContain('Mail checks could not run: DNS gave no answer here.');
    expect(result.decisions[0]).toMatchObject({ outcome: 'new', lead: { mxOk: false } });
  });

  it('reads the date order it is given', async () => {
    const result = await runLeadImport({
      text: 'email,date\nnew.person@example.com,11/8/2026\n',
      file: 'us.csv',
      mode: 'dry-run',
      dateOrder: 'mdy',
      sql: app,
      checkDomain,
    });
    expect(result.decisions[0]?.lead?.formDate).toBe('2026-11-08');
  });
});

describe('the command line', () => {
  const run = (args: string[]) =>
    promisify(execFile)('node', ['--import', 'tsx', join(import.meta.dirname, 'cli.ts'), ...args], {
      env: { ...process.env, DATABASE_URL: '' },
    }).then(
      () => ({ code: 0, stderr: '' }),
      (error: { code: number; stderr: string }) => ({ code: error.code, stderr: error.stderr }),
    );

  it('needs one file and exactly one of --dry-run and --commit', async () => {
    for (const args of [
      [],
      [FIXTURE],
      [FIXTURE, '--dry-run', '--commit'],
      ['a', 'b', '--commit'],
    ]) {
      const result = await run(args);
      expect({ args, code: result.code }).toEqual({ args, code: 2 });
      expect(result.stderr).toContain('Usage: pnpm leads:import');
    }
    const order = await run([FIXTURE, '--dry-run', '--date-order', 'ydm']);
    expect(order.stderr).toContain('--date-order is iso, mdy or dmy.');
  }, 60_000);
});
