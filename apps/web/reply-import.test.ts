import { readFileSync } from 'node:fs';

import { terms } from '@sp/config';
import {
  createSessionStore,
  issueConsoleInvite,
  migrate,
  type RateLimiter,
  type SessionStore,
} from '@sp/db';
import { claudeClient, type Claude } from '@sp/integrations';
import { claudeMessage, claudeStub, named } from '@sp/integrations/fixtures/claude';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { REPLY_FILE_LIMIT, replyImportRoutes, type ReplyPreviewAnswer } from './lib/reply-import';

const ORIGIN = 'https://streamerpay.example';
const NOW = new Date('2027-01-04T09:00:00Z');
const allowAll: RateLimiter = { check: async () => ({ allowed: true }) };
const fixture = (name: string) =>
  readFileSync(new URL(`../../tools/leads-import/fixtures/${name}`, import.meta.url));

/**
 * The console's import of old replies (plan 11.1 step 4, 14.2) on a real database as the app role:
 * the file goes up as it is, a founder sees what it brings and imports what they ticked, audited,
 * and nobody else gets anything.
 */
describe('the import of old replies, in the console (plan 11.1, 14.2)', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  let sessions: SessionStore;
  let founder = { id: '', cookie: '' };
  let buyerCookie = '';
  let claude: Claude | null = null;

  const routes = () =>
    replyImportRoutes(() => ({
      sql: app,
      sessions,
      limiter: allowAll,
      origin: ORIGIN,
      env: { TRUSTED_PROXY_HEADER: undefined },
      clock: () => NOW,
      claude,
    }));
  const upload = (file: Uint8Array | string, cookie = founder.cookie, headers = {}) =>
    routes().preview(
      new Request(`${ORIGIN}/console/api/leads/replies`, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream', cookie, ...headers },
        body: typeof file === 'string' ? file : new Uint8Array(file),
      }),
    );
  const take = (body: unknown, cookie = founder.cookie) =>
    routes().import(
      new Request(`${ORIGIN}/console/api/leads/replies/import`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify(body),
      }),
    );
  const read = async (response: Promise<Response>) =>
    (await (await response).json()) as ReplyPreviewAnswer;
  /** Claude, as it would read the fixture's replies. */
  const reader = () =>
    claudeClient({
      apiKey: 'sk-ant-fixture-key',
      model: terms.ai_model,
      log: () => undefined,
      fetch: claudeStub(({ body }) => {
        const [data] = body.messages as { content: string }[];
        const { reply } = JSON.parse(data?.content ?? '{}') as { reply: string };
        if (reply.includes('cy_after_dark')) return claudeMessage(named({ name: 'cy_after_dark' }));
        return claudeMessage(
          reply.includes('jo_jo')
            ? named({ name: 'jo_jo', confidence: 'low' })
            : named({ platform: 'none', name: '' }),
        );
      }).fetch,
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
    const cookie = async (userId: string, method: 'passkey' | 'email_code') =>
      `__Host-sp_session=${(await sessions.signIn({ userId, method })).token}`;
    const invite = await issueConsoleInvite(db.sql, { email: 'owner@example.test', now: NOW });
    founder = { id: invite.userId, cookie: await cookie(invite.userId, 'passkey') };
    const [buyer] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES ('buyer@example.test', 'buyer@example.test')
      RETURNING id
    `;
    buyerCookie = await cookie(buyer?.id ?? '', 'email_code');
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });

  beforeEach(async () => {
    claude = null;
    await db.sql`DELETE FROM funnel_events`;
    await db.sql`DELETE FROM leads`;
    await db.sql`DELETE FROM suppressions`;
    await db.sql`
      INSERT INTO leads (email, email_normalized, import_batch_id, mx_ok, channel_url_hint)
      SELECT name || '@example.com', name || '@example.com', gen_random_uuid(), true,
             CASE WHEN name = 'dee' THEN 'https://twitch.tv/dee_live' END
      FROM unnest(${['maya.plays', 'bo', 'cy', 'ada', 'dee', 'hal', 'jo']}::text[]) AS name
    `;
  });
  const links = async () =>
    Object.fromEntries(
      (
        await db.sql<{ email: string; url: string }[]>`
          SELECT split_part(email, '@', 1) AS email, channel_url_hint AS url FROM leads
          WHERE channel_url_hint IS NOT NULL AND email <> 'dee@example.com' ORDER BY email
        `
      ).map(({ email, url }) => [email, url]),
    );
  const audits = () => db.sql`
    SELECT actor, after FROM audit_log WHERE action = 'lead.import_replies' ORDER BY at, id
  `;

  it('shows what a mailbox holds for our leads, and of strangers only their number', async () => {
    claude = reader();
    const response = await upload(fixture('replies.mbox'));
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const text = await response.text();
    const preview = JSON.parse(text) as ReplyPreviewAnswer;
    expect(preview).toMatchObject({ unit: 'message', linksTotal: 4, stopsTotal: 1, unread: null });
    expect(preview.tiles.map(({ key, count }) => [key, count])).toEqual([
      ['link', 4],
      ['stop', 1],
      ['no_link', 1],
      ['known', 1],
      ['not_a_lead', 5],
      ['skipped', 3],
    ]);
    expect(
      preview.links.map(({ email, url, byClaude, unsure }) => [email, url, byClaude, unsure]),
    ).toEqual([
      ['maya.plays@example.com', 'https://www.twitch.tv/maya_plays', false, false],
      ['bo@example.com', 'https://youtube.com/@BoBuilds', false, false],
      ['cy@example.com', 'https://www.twitch.tv/cy_after_dark', true, false],
      ['jo@example.com', 'https://www.twitch.tv/jo_jo', true, true],
    ]);
    expect(preview.stops.map(({ at, email }) => [at, email])).toEqual([[5, 'ada@example.com']]);
    expect(preview.rest).toEqual([
      { at: 6, email: 'dee@example.com', reason: 'We have a link for them already' },
      { at: 11, email: 'hal@example.com', reason: 'Names no channel' },
    ]);
    // Neither the strangers nor what anyone wrote.
    expect(text).not.toMatch(/sam|shop|ivy|mistake|What is this about/);
    // Nothing is written by looking.
    expect(await links()).toEqual({});
    expect(await audits()).toEqual([]);
  });

  it('imports what the founder ticked, in their name, once', async () => {
    claude = reader();
    const { links: found, stops } = await read(upload(fixture('replies.mbox')));
    const ticked = found.filter(({ unsure }) => !unsure);
    const body = {
      file: 'replies.mbox',
      links: ticked.map(({ leadId, url }) => ({ leadId, url })),
      stops: stops.map(({ leadId }) => leadId),
    };
    const response = await take(body);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ linked: 3, stopped: 1 });
    expect(await links()).toEqual({
      'maya.plays': 'https://www.twitch.tv/maya_plays',
      bo: 'https://youtube.com/@BoBuilds',
      cy: 'https://www.twitch.tv/cy_after_dark',
    });
    expect(await db.sql`SELECT email_normalized, source FROM suppressions`).toEqual([
      { email_normalized: 'ada@example.com', source: 'reply_import' },
    ]);
    expect(await audits()).toEqual([
      {
        actor: `founder:${founder.id}`,
        after: { file: 'replies.mbox', linked: 3, stopped: 1 },
      },
    ]);
    // Pressed twice, or a second founder with the same file.
    expect(await (await take(body)).json()).toEqual({ linked: 0, stopped: 0 });
    expect(await audits()).toHaveLength(1);
    expect((await db.sql`SELECT 1 FROM leads`).length).toBe(7);
  });

  it('works without a key, and says which replies nobody read', async () => {
    expect(await read(upload(fixture('replies.mbox')))).toMatchObject({
      linksTotal: 2,
      unread: { count: 3, why: 'no_key' },
    });
    const failing = claudeStub({ status: 401, type: 'authentication_error' });
    claude = claudeClient({
      apiKey: 'sk-ant-fixture-key',
      model: terms.ai_model,
      log: () => undefined,
      fetch: failing.fetch,
    });
    expect(await read(upload(fixture('replies.mbox')))).toMatchObject({
      linksTotal: 2,
      unread: { count: 3, why: 'no_answer' },
    });
    // Declined replies, or more of them than one upload has time for.
    claude = claudeClient({
      apiKey: 'sk-ant-fixture-key',
      model: terms.ai_model,
      log: () => undefined,
      fetch: claudeStub(claudeMessage('', { content: [], stop_reason: 'refusal' })).fetch,
    });
    expect(await read(upload(fixture('replies.mbox')))).toMatchObject({
      unread: { count: 3, why: 'too_many' },
    });
  });

  it('takes a CSV, and says what is wrong with one it cannot read', async () => {
    expect(await read(upload(fixture('replies.csv')))).toMatchObject({
      unit: 'line',
      linksTotal: 1,
      links: [{ at: 2, url: 'https://www.twitch.tv/maya_plays' }],
    });
    const columns = await upload('Name,Address\nMaya,maya.plays@example.com');
    expect(columns.status).toBe(422);
    expect(await columns.json()).toMatchObject({
      error: {
        code: 'unreadable_file',
        message: expect.stringMatching(/^No column holds .* Name its columns From, Body/) as string,
      },
    });
    const broken = await upload('From,Body\nmaya.plays@example.com,"hi');
    expect(await broken.json()).toMatchObject({
      error: { message: 'Line 2, column 2: a quoted field never ends' },
    });
    expect((await upload('')).status).toBe(422);
  });

  it('refuses what is no file, too large, or no link of a channel', async () => {
    const big = new Uint8Array(REPLY_FILE_LIMIT + 1);
    expect((await upload(big)).status).toBe(413);
    expect((await upload('x', founder.cookie, { 'content-type': 'application/json' })).status).toBe(
      415,
    );

    const [lead] = await db.sql<{ id: string }[]>`SELECT id FROM leads WHERE email LIKE 'bo@%'`;
    const leadId = lead?.id ?? '';
    for (const wrong of [
      { links: [], stops: [] },
      { links: [{ leadId, url: 'https://evil.example/x' }], stops: [] },
      { links: [{ leadId, url: 'javascript:alert(1)' }], stops: [] },
      { links: [{ leadId, url: 'twitch.tv/bo_live' }], stops: [] },
      { links: [{ leadId: 'x', url: 'https://twitch.tv/bo_live' }], stops: [] },
      { links: Array(501).fill({ leadId, url: 'https://twitch.tv/bo_live' }), stops: [] },
    ]) {
      const response = await take({ file: 'x', ...wrong });
      expect(response.status, JSON.stringify(wrong).slice(0, 90)).toBe(400);
    }
    expect(await links()).toEqual({});
  });

  it('is for founders', async () => {
    for (const cookie of ['', buyerCookie]) {
      expect((await upload(fixture('replies.mbox'), cookie)).status).toBe(401);
      expect((await take({ file: 'x', links: [], stops: [] }, cookie)).status).toBe(401);
    }
  });
});
