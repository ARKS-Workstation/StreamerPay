import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { terms } from '@sp/config';
import { migrate, unsubscribeAddress } from '@sp/db';
import { claudeClient, csvFileReplies, mboxReplies } from '@sp/integrations';
import { claudeMessage, claudeStub, named } from '@sp/integrations/fixtures/claude';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { runReplyImport } from './replies';

const ROOT = join(import.meta.dirname, '..', '..', '..');
const fixture = (name: string) => join(import.meta.dirname, '..', 'fixtures', name);
const mbox = readFileSync(fixture('replies.mbox'));
const csv = readFileSync(fixture('replies.csv'));
const NOW = new Date('2027-01-11T09:00:00Z');

describe('pnpm leads:import-replies (plan 11.1 step 4)', () => {
  const db = useTestDatabase();
  let app: postgres.Sql | null = null;

  beforeEach(async () => {
    await migrate(db.url);
    app ??= postgres(db.url, {
      prepare: false,
      max: 2,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    // Each test starts from the same leads; the creator and the one who unsubscribed stay.
    await db.sql`DELETE FROM funnel_events`;
    await db.sql`DELETE FROM leads`;
    await db.sql`DELETE FROM suppressions`;
    await db.sql`DELETE FROM email_preferences`;
    await db.sql`
      INSERT INTO leads (email, email_normalized, import_batch_id, mx_ok, channel_url_hint)
      SELECT name || '@example.com', name || '@example.com', gen_random_uuid(), true,
             CASE WHEN name = 'dee' THEN 'https://twitch.tv/dee_live' END
      FROM unnest(${['maya.plays', 'bo', 'cy', 'ada', 'dee', 'eve', 'fay', 'gus', 'hal', 'ivy', 'jo']}::text[]) AS name
    `;
    await db.sql`
      WITH eve AS (
        INSERT INTO users (email, email_normalized) VALUES ('eve@example.com', 'eve@example.com')
        ON CONFLICT DO NOTHING RETURNING id
      )
      INSERT INTO creators (user_id, handle) SELECT id, 'eve_live' FROM eve
    `;
    await unsubscribeAddress(db.sql, 'fay@example.com', { source: 'test', now: NOW });
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await app?.end({ timeout: 5 });
  });

  /** The model, as it would read the fixture's replies. */
  const claude = () => {
    const { fetch, requests } = claudeStub(({ body }) => {
      const [data] = body.messages as { content: string }[];
      const { reply } = JSON.parse(data?.content ?? '{}') as { reply: string };
      if (reply.includes('cy_after_dark')) return claudeMessage(named({ name: 'cy_after_dark' }));
      if (reply.includes('jo_jo')) {
        return claudeMessage(named({ name: 'jo_jo', confidence: 'low' }));
      }
      return claudeMessage(named({ platform: 'none', name: '' }));
    });
    return {
      requests,
      claude: claudeClient({
        apiKey: 'sk-ant-fixture-key',
        model: terms.ai_model,
        fetch,
        log: () => undefined,
      }),
    };
  };
  const sql = () => app ?? db.sql;
  const importMailbox = (mode: 'dry-run' | 'commit', withClaude = true) => {
    const model = claude();
    return runReplyImport({
      replies: mboxReplies([mbox]),
      file: 'replies.mbox',
      unit: 'message',
      mode,
      sql: sql(),
      claude: withClaude ? model.claude : null,
      now: NOW,
    }).then((result) => ({ ...result, requests: model.requests }));
  };
  const links = async () =>
    Object.fromEntries(
      (
        await db.sql<{ email: string; url: string }[]>`
          SELECT split_part(email, '@', 1) AS email, channel_url_hint AS url FROM leads
          WHERE channel_url_hint IS NOT NULL ORDER BY email
        `
      ).map(({ email, url }) => [email, url]),
    );
  const count = async (table: 'leads' | 'inbound_replies' | 'funnel_events' | 'audit_log') =>
    Number((await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM ${db.sql(table)}`)[0]?.n);

  it('dry run: says what every message is worth, and writes nothing', async () => {
    const { report, rows, requests, done } = await importMailbox('dry-run');
    await expect(report).toMatchFileSnapshot('./__snapshots__/replies-dry-run.txt');
    expect(rows).toHaveLength(15);
    expect(done).toEqual({ linked: 0, stopped: 0 });
    expect(await links()).toEqual({ dee: 'https://twitch.tv/dee_live' });
    expect(await count('audit_log')).toBe(0);
    // Claude reads three replies: those of leads in which a search finds no link, and only them.
    const asked = requests.map(({ body }) => JSON.stringify(body.messages));
    expect(asked).toHaveLength(3);
    expect(asked.join('')).not.toMatch(/maya|sams_shop|@/);
  });

  it('commit: fills in the links that are sure, stops writing to who asked, makes no lead', async () => {
    const before = await count('leads');
    const { done, report } = await importMailbox('commit');
    expect(done).toEqual({ linked: 4, stopped: 1 });
    expect(report).toContain('Imported 4 channel links and 1 request to stop.');
    expect(await links()).toEqual({
      'maya.plays': 'https://www.twitch.tv/maya_plays',
      bo: 'https://youtube.com/@BoBuilds',
      cy: 'https://www.twitch.tv/cy_after_dark',
      dee: 'https://twitch.tv/dee_live',
      ivy: 'https://twitch.tv/ivy_streams',
    });
    expect(await count('leads')).toBe(before);
    expect(
      await db.sql`
        SELECT l.status, s.reason, s.source FROM leads l
        JOIN suppressions s ON s.email_normalized = l.email_normalized
        WHERE l.email = 'ada@example.com'
      `,
    ).toEqual([{ status: 'unsubscribed', reason: 'unsubscribe', source: 'reply_import' }]);

    // An old answer to the form is no engagement with our emails, and nothing of it is kept.
    expect(await db.sql`SELECT 1 FROM funnel_events WHERE event = 'lead.engaged'`).toHaveLength(0);
    expect(await count('inbound_replies')).toBe(0);
    const audit = await db.sql<{ entity: string }[]>`
      SELECT actor, action, entity, after FROM audit_log
    `;
    expect(audit).toEqual([
      {
        actor: 'system:leads-import-replies',
        action: 'lead.import_replies',
        entity: expect.stringMatching(/^lead_reply_import:[0-9a-f-]{36}$/) as string,
        after: { file: 'replies.mbox', linked: 4, stopped: 1 },
      },
    ]);

    // The same file again changes nothing and leaves no trace.
    const again = await importMailbox('commit');
    expect(again.done).toEqual({ linked: 0, stopped: 0 });
    expect(again.report).toContain('Nothing was imported.');
    expect(again.counts).toMatchObject({ link: 1, stop: 0, has_link: 6 });
    expect(await count('audit_log')).toBe(1);
  });

  it('works without a key: the search alone, and the rest is named as not read', async () => {
    const { report, counts, requests } = await importMailbox('dry-run', false);
    expect(requests).toEqual([]);
    expect(counts).toMatchObject({ link: 3, unread: 3, no_link: 0 });
    expect(report).toContain('No link found, and not read by Claude:\n  message 4: cy@example.com');
    expect(report).toContain('ANTHROPIC_API_KEY is not set.');
  });

  it('keeps a link that somebody added while the import ran', async () => {
    await db.sql`UPDATE leads SET channel_url_hint = NULL WHERE email = 'dee@example.com'`;
    const { rows } = await importMailbox('dry-run');
    const dee = rows.find(({ email }) => email === 'dee@example.com');
    expect(dee).toMatchObject({ outcome: 'link', url: 'https://twitch.tv/dee_new' });
    const { importReplies } = await import('@sp/db');
    await db.sql`
      UPDATE leads SET channel_url_hint = 'https://twitch.tv/dee_live'
      WHERE email = 'dee@example.com'
    `;
    const input = { links: [{ leadId: dee?.leadId ?? '', url: dee?.url ?? '' }], stops: [] };
    const batch = { id: crypto.randomUUID(), actor: 'system:test', file: 'x', now: NOW };
    expect(await importReplies(sql(), input, batch)).toEqual({ linked: 0, stopped: 0 });
    expect(await links()).toMatchObject({ dee: 'https://twitch.tv/dee_live' });
    // And never writes what is no channel link, whoever passes it on.
    await expect(
      importReplies(
        sql(),
        { links: [{ leadId: dee?.leadId ?? '', url: 'https://evil.example/x' }], stops: [] },
        batch,
      ),
    ).rejects.toThrow('not a channel link');
  });

  it('reads a CSV the same way', async () => {
    const { rows, report } = await runReplyImport({
      replies: csvFileReplies(csv),
      file: 'replies.csv',
      unit: 'line',
      mode: 'dry-run',
      sql: sql(),
      claude: claude().claude,
    });
    expect(rows.map(({ at, outcome, url }) => [at, outcome, url])).toEqual([
      [2, 'link', 'https://www.twitch.tv/maya_plays'],
      [6, 'link', 'https://www.twitch.tv/cy_after_dark'],
      [7, 'not_a_lead', undefined],
    ]);
    expect(report).toContain('line 6: cy@example.com: https://www.twitch.tv/cy_after_dark (Claude');
  });

  describe('as an operator runs it', () => {
    const run = async (args: string[], env: Record<string, string> = {}) => {
      const { ANTHROPIC_API_KEY: _key, DATABASE_URL: _url, ...rest } = process.env;
      try {
        const { stdout } = await promisify(execFile)(
          'pnpm',
          ['--silent', 'leads:import-replies', ...args],
          { cwd: ROOT, env: { ...rest, ...env } },
        );
        return { code: 0, out: stdout };
      } catch (error) {
        const failed = error as { code: number; stdout: string; stderr: string };
        return { code: failed.code, out: failed.stdout + failed.stderr };
      }
    };

    it('takes an mbox or a CSV, and writes only with --commit', { timeout: 60_000 }, async () => {
      const env = { APP_ENV: 'test', DATABASE_URL: db.url };
      const dry = await run([fixture('replies.csv'), '--dry-run'], env);
      expect(dry).toMatchObject({ code: 0 });
      expect(dry.out).toContain('Run again with --commit to import 1 channel link.');
      const commit = await run([fixture('replies.mbox'), '--commit'], env);
      expect(commit).toMatchObject({ code: 0 });
      expect(commit.out).toContain('Imported 3 channel links and 1 request to stop.');
      expect(Object.keys(await links())).toEqual(['bo', 'dee', 'ivy', 'maya.plays']);
    });

    it('says what it cannot read, or needs', { timeout: 60_000 }, async () => {
      const [none, folder, columns, noDatabase] = await Promise.all([
        run([fixture('missing.mbox'), '--dry-run']),
        run([join(fixture('leads.csv'), '..'), '--dry-run']),
        run([fixture('leads.csv'), '--dry-run']),
        run([fixture('replies.csv'), '--dry-run'], { APP_ENV: 'test' }),
      ]);
      expect(none).toMatchObject({
        code: 2,
        out: expect.stringContaining('Cannot read') as string,
      });
      expect(folder.out).toContain('is a folder: name the file called mbox in it.');
      expect(columns.code).toBe(1);
      expect(columns.out).toMatch(/^No column holds .*The file's columns: "/);
      expect(noDatabase).toMatchObject({
        code: 2,
        out: expect.stringContaining('DATABASE_URL is missing') as string,
      });
    });
  });
});
