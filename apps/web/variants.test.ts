import {
  createSessionStore,
  getVariant,
  issueConsoleInvite,
  migrate,
  type RateLimiter,
  type SessionStore,
} from '@sp/db';
import { slotsIn } from '@sp/emails';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import { NextRequest } from 'next/server';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { exampleNote, stepName, variantResults } from './chrome/variant-copy';
import { FRAMEABLE_PREFIX } from './lib/security-headers';
import { PREVIEW_POLICY, previewValues, variantRoutes } from './lib/variants';
import nextConfig from './next.config';
import { proxy } from './proxy';

const ORIGIN = 'https://streamerpay.example';
const allowAll: RateLimiter = { check: async () => ({ allowed: true }) };

/**
 * The console's variant review routes (plan 11.6, design 7.2) on a real database as the app
 * role: approving signs a clean draft into a free slot, the check refuses a draft with a figure,
 * retiring frees a slot, rewrites save as drafts, and the preview is the founders' own frame.
 */
describe('variant review routes (plan 11.6)', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  let sessions: SessionStore;
  let founderCookie = '';
  let buyerCookie = '';
  const routes = () =>
    variantRoutes(() => ({
      sql: app,
      sessions,
      limiter: allowAll,
      origin: ORIGIN,
      env: { TRUSTED_PROXY_HEADER: undefined },
    }));
  const post = (path: string, body: unknown, cookie = founderCookie) =>
    new Request(`${ORIGIN}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify(body),
    });
  /** Approves a variant as it stands, as a founder does who has just read it. */
  const approve = async (id: string, body: object = { signature: 'Alex', reason: 'Go' }) => {
    const [read] = await db.sql`
      SELECT subject_template AS subject, preheader_template AS preheader, body_template AS body
      FROM message_variants WHERE id = ${id}
    `;
    return routes().approve(
      post(`/console/api/variants/${id}/approve`, { read: { ...read }, ...body }),
      id,
    );
  };
  const get = (path: string, cookie = founderCookie) =>
    new Request(`${ORIGIN}${path}`, { headers: { cookie } });
  const e1 = async () =>
    (await db.sql<{ id: string }[]>`SELECT id FROM message_variants WHERE step = 'e1'`)[0]?.id ??
    '';
  const draft = async (step: string, body: string) =>
    (
      await db.sql<{ id: string }[]>`
        INSERT INTO message_variants (step, slot, subject_template, preheader_template, body_template)
        VALUES (${step}, 1, 'A subject', 'A preheader.', ${body}) RETURNING id
      `
    )[0]?.id ?? '';

  beforeAll(async () => {
    vi.stubEnv('APP_ENV', 'test');
    vi.stubEnv('PUBLIC_ORIGIN', ORIGIN);
    vi.stubEnv('OUR_HOSTS', 'play.example');
    vi.stubEnv('COMPANY_LEGAL_NAME', 'StreamerPay Games AB');
    vi.stubEnv('COMPANY_POSTAL_ADDRESS', 'Storgatan 1, 111 22 Stockholm, Sweden');
    vi.stubEnv('COMPANY_CONTACT_EMAIL', 'hello@streamerpay.example');
    await migrate(db.url);
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    sessions = createSessionStore(app);
    const { userId } = await issueConsoleInvite(db.sql, {
      email: 'owner@example.test',
      now: new Date(),
    });
    founderCookie = `__Host-sp_session=${(await sessions.signIn({ userId, method: 'passkey' })).token}`;
    const [buyer] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES ('buyer@example.test', 'buyer@example.test')
      RETURNING id
    `;
    buyerCookie = `__Host-sp_session=${(await sessions.signIn({ userId: buyer?.id ?? '', method: 'email_code' })).token}`;
  }, DATABASE_HOOK_TIMEOUT_MS);

  afterAll(async () => {
    vi.unstubAllEnvs();
    await app.end({ timeout: 5 });
  });

  it('approves the E1 draft, signed with an accented name, into slot 1, audited', async () => {
    const id = await e1();
    const response = await approve(id, { signature: 'Björn', reason: 'Reads well' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id, status: 'approved', slot: 1 });
    const [row] = await db.sql<{ signature: string }[]>`
      SELECT signature FROM message_variants WHERE id = ${id}
    `;
    expect(row?.signature).toBe('Björn');
    const [audit] = await db.sql<{ reason: string }[]>`
      SELECT reason FROM audit_log WHERE action = 'message_variant.approve' AND entity = ${`message_variant:${id}`}
    `;
    expect(audit?.reason).toBe('Reads well');
  });

  it('refuses a draft the check finds a figure in, naming it, and refuses a bad signature', async () => {
    const id = await draft('checked', 'Earn 30 a copy.\n\nSecond paragraph.');
    const refused = await approve(id);
    expect(refused.status).toBe(422);
    expect(await refused.json()).toMatchObject({
      error: {
        code: 'draft_refused',
        problems: expect.arrayContaining([{ field: 'body', kind: 'digit', found: '3' }]),
      },
    });
    const clean = await draft(
      'checked',
      'Earn {{creator_share}} of each sale after sales tax and card fees.\n\nSecond.',
    );
    for (const signature of ['', 'Alex2', '{{name}}']) {
      const response = await approve(clean, { signature, reason: 'Go' });
      expect({ signature, status: response.status }).toEqual({ signature, status: 400 });
    }
  });

  it('approves what the founder read and the check passed, not what somebody saved since', async () => {
    const id = await draft('reread', 'First.\n\nSecond.');
    const read = { subject: 'A subject', preheader: 'A preheader.', body: 'First.\n\nSecond.' };
    // Saved while the review page was open: it promises a figure, which the check would refuse.
    await db.sql`
      UPDATE message_variants SET body_template = 'Earn 5000 a month.\n\nSecond.' WHERE id = ${id}
    `;
    const behind = await approve(id, { signature: 'Alex', reason: 'Go', read });
    expect(behind.status).toBe(409);
    expect(await behind.json()).toMatchObject({
      error: {
        code: 'changed',
        message: 'Someone changed this draft. Close this and read it again.',
      },
    });
    expect((await approve(id)).status).toBe(422);
    for (const body of [{ read: undefined }, { read: { ...read, body: 'x'.repeat(5001) } }]) {
      expect((await approve(id, { signature: 'Alex', reason: 'Go', ...body })).status).toBe(400);
    }
    const [row] = await db.sql`SELECT status FROM message_variants WHERE id = ${id}`;
    expect(row).toEqual({ status: 'draft' });
  });

  it('lets a draft link to any host of ours, and to no other', async () => {
    const linked = async (step: string, host: string) =>
      (await approve(await draft(step, `See https://${host}/join first.\n\nSecond paragraph.`)))
        .status;
    expect(await linked('linked_site', 'streamerpay.example')).toBe(200);
    expect(await linked('linked_second', 'play.example')).toBe(200);
    expect(await linked('linked_other', 'another.example')).toBe(422);
  });

  it('caps a step at three approved, and retiring one frees its slot', async () => {
    const body = 'First paragraph.\n\nSecond paragraph.';
    const ids = [
      await draft('capped', body),
      await draft('capped', body),
      await draft('capped', body),
      await draft('capped', body),
    ];
    for (const id of ids.slice(0, 3)) {
      expect((await approve(id)).status).toBe(200);
    }
    const full = await approve(ids[3] ?? '');
    expect(full.status).toBe(409);
    expect(await full.json()).toMatchObject({
      error: { code: 'full', message: 'Retire one first: at most 3 approved per step.' },
    });
    const retired = await routes().retire(
      post(`/console/api/variants/${ids[0]}/retire`, { reason: 'Weakest' }),
      ids[0] ?? '',
    );
    expect(await retired.json()).toMatchObject({ status: 'retired' });
    const again = await approve(ids[3] ?? '');
    expect(await again.json()).toMatchObject({ status: 'approved', slot: 1 });
  });

  it('retires a draft that nobody approved, once', async () => {
    const id = await draft('unwanted', 'First.\n\nSecond.');
    const retire = () =>
      routes().retire(post(`/console/api/variants/${id}/retire`, { reason: 'Not this one' }), id);
    expect(await (await retire()).json()).toEqual({ id, status: 'retired', slot: 1 });
    expect((await retire()).status).toBe(409);
  });

  it('saves a rewrite as a new draft of the same step, and edits only drafts', async () => {
    const approved = await e1();
    const rewrite = await routes().saveDraft(
      post('/console/api/variants', {
        from: approved,
        subject: 'A sharper subject',
        preheader: 'One more line.',
        body: 'Hi,\r\n\r\nShorter.',
        reason: 'Try a sharper subject',
      }),
    );
    expect(rewrite.status).toBe(200);
    const { id } = (await rewrite.json()) as { id: string };
    const [row] = await db.sql<{ step: string; status: string; body_template: string }[]>`
      SELECT step, status, body_template FROM message_variants WHERE id = ${id}
    `;
    expect(row).toEqual({ step: 'e1', status: 'draft', body_template: 'Hi,\n\nShorter.' });
    const edit = await routes().saveDraft(
      post('/console/api/variants', {
        id: approved,
        subject: 'Too late',
        preheader: 'x',
        body: 'a\n\nb',
        reason: 'Change it',
      }),
    );
    expect(edit.status).toBe(409);
  });

  it('serves the preview to founders only, under its own strict policy, light or dark', async () => {
    const id = await e1();
    const light = await routes().preview(get(`/console/preview/variants/${id}`), id);
    expect(light.status).toBe(200);
    expect(light.headers.get('content-security-policy')).toBe(PREVIEW_POLICY);
    expect(PREVIEW_POLICY).toContain("frame-ancestors 'self'");
    expect(PREVIEW_POLICY).toContain('sandbox');
    expect(PREVIEW_POLICY).not.toContain('script-src');
    expect(light.headers.get('x-frame-options')).toBe('SAMEORIGIN');
    const html = await light.text();
    expect(html).toContain('about $7.62 a copy');
    expect(html).toContain('@media (prefers-color-scheme: dark)');
    const dark = await (
      await routes().preview(get(`/console/preview/variants/${id}?scheme=dark`), id)
    ).text();
    expect(dark).not.toContain('@media (prefers-color-scheme: dark)');
    expect(dark).toContain('@media all');
    for (const cookie of ['', buyerCookie]) {
      const refused = await routes().preview(get(`/console/preview/variants/${id}`, cookie), id);
      expect([401, 403]).toContain(refused.status);
    }
    const missing = await routes().preview(get('/console/preview/variants/x'), 'x');
    expect(missing.status).toBe(404);
  });

  it('shows the emails about a missing link as a streamer gets them, text to paste and all', async () => {
    for (const [step, subject] of [
      ['missing_link_video', 'Your link is missing on “Horror, part 1: the first night”'],
      ['missing_link_stream', 'Nobody has used your link since “Horror, part 1: the first night”'],
    ] as const) {
      const [row] = await db.sql<{ id: string }[]>`
        SELECT id FROM message_variants WHERE step = ${step} AND status = 'draft'
      `;
      const id = row?.id ?? '';
      const html = await (
        await routes().preview(get(`/console/preview/variants/${id}`), id)
      ).text();
      expect(html).toContain('“Horror, part 1: the first night”');
      expect(html).toContain('Get Horror for less with code MAYA. I earn a commission');
      expect(html).toContain('/games/horror?code=MAYA&amp;s=preview');
      expect(html).toContain(`href="${ORIGIN}/dashboard"`);
      expect(html).not.toContain('/join');
      expect(html).not.toContain('{{');
      const variant = await getVariant(db.sql, id);
      expect(previewValues(step).title).toBe('“Horror, part 1: the first night”');
      expect(variant?.subject.replace('{{title}}', previewValues(step).title ?? '')).toBe(subject);
      expect((await approve(id)).status).toBe(200);
    }
  });

  it('shows E3 and the invitation to a playtest, each in its own layout', async () => {
    const seeded = async (step: string) => {
      const [row] = await db.sql<{ id: string }[]>`
        SELECT id FROM message_variants WHERE step = ${step} AND status = 'draft'
      `;
      const id = row?.id ?? '';
      const preview = await routes().preview(get(`/console/preview/variants/${id}`), id);
      const html = await preview.text();
      expect(html).not.toContain('{{');
      expect((await approve(id)).status).toBe(200);
      return html;
    };
    const e3 = await seeded('e3_playtest');
    expect(e3).toContain('Horror is in playtest.');
    expect(e3).toContain('Sign in with Twitch or YouTube');
    expect(e3).toContain('/join?t=preview');
    const invitation = await seeded('playtest_invite');
    expect(invitation).toContain('It works until March 19, 2035 at 18:00 UTC');
    expect(invitation).toMatch(/<h1\b[^>]*>Horror<\/h1>/);
    expect(invitation).toContain(`href="${ORIGIN}/library"`);
    expect(previewValues('playtest_invite').playtest_end).toBe('March 19, 2035 at 18:00 UTC');
    // A draft with a paragraph too many shows as well; the check says what is wrong.
    const long = await draft('playtest_invite', 'Play {{game}}.\n\nIt ends {{playtest_end}}.');
    const shown = await routes().preview(get(`/console/preview/variants/${long}`), long);
    expect(await shown.text()).toContain('Play Horror. It ends March 19, 2035 at 18:00 UTC.');
    expect(previewValues('e1').game).toBeUndefined();
  });

  it('shows the emails of the two daily triggers the same way, each with its examples', async () => {
    const steps = await db.sql<{ id: string; step: string }[]>`
      SELECT id, step FROM message_variants WHERE status = 'draft'
        AND step IN ('no_sale', 'stall_next', 'stall_sold') ORDER BY step, slot
    `;
    expect(steps.map(({ step }) => step)).toEqual([
      ...['no_sale', 'no_sale', 'no_sale', 'stall_next', 'stall_sold'],
    ]);
    const shows = {
      no_sale: ['Your link worked on 2 of your last 3 streams and videos.', '/games/horror?'],
      stall_next: ['You’ve shown your viewers Horror.', '/games/cozy?'],
      stall_sold: ['have brought you $22.86 so far, from 3 sales.', '/games/cozy?'],
    };
    for (const { id, step } of steps) {
      const html = await (
        await routes().preview(get(`/console/preview/variants/${id}`), id)
      ).text();
      for (const part of shows[step as keyof typeof shows]) expect(html).toContain(part);
      expect(html).toContain(`href="${ORIGIN}/dashboard"`);
      expect(html).not.toContain('{{');
      expect(stepName(step)).not.toBe(step.replace('_', ' '));
      expect(exampleNote(slotsIn((await getVariant(db.sql, id))?.body ?? ''))).toMatch(/example/);
      expect((await approve(id)).status).toBe(200);
    }
  });

  it('refuses a slot that emails of its step cannot fill, since it would never be sent', async () => {
    const refusal = async (step: string, slot: string) => {
      const id = await draft(step, `About {{${slot}}} first.\n\nSecond paragraph.`);
      const response = await approve(id);
      return response.status === 200 ? null : await response.json();
    };
    const unknown = (slot: string) => ({
      error: {
        code: 'draft_refused',
        problems: [{ field: 'body', kind: 'unknown_slot', found: `{{${slot}}}` }],
      },
    });
    expect(await refusal('missing_link_video', 'title')).toBeNull();
    expect(await refusal('missing_link_video', 'form_date')).toMatchObject(unknown('form_date'));
    expect(await refusal('e2', 'form_date')).toBeNull();
    expect(await refusal('e2', 'title')).toMatchObject(unknown('title'));
    expect(await refusal('e3_playtest', 'game')).toBeNull();
    expect(await refusal('e3_playtest', 'playtest_end')).toMatchObject(unknown('playtest_end'));
    // The layout of an invitation has room for one paragraph.
    expect(await refusal('playtest_invite', 'playtest_end')).toMatchObject({
      error: { problems: [{ field: 'body', kind: 'one_paragraph', found: '2 paragraphs' }] },
    });
    // And it has to say when the playtest ends.
    expect(await refusal('playtest_invite', 'game')).toMatchObject({
      error: {
        problems: [
          { field: 'body', kind: 'missing_slot', found: '{{playtest_end}}' },
          { field: 'body', kind: 'one_paragraph' },
        ],
      },
    });
    // There is no money to speak of after a series without a sale, and it leads with the next game.
    expect(await refusal('stall_next', 'series_sales')).toMatchObject({
      error: {
        problems: [
          { field: 'body', kind: 'unknown_slot', found: '{{series_sales}}' },
          { field: 'subject', kind: 'missing_slot', found: '{{next_game}}' },
        ],
      },
    });
  });

  it('lets only the preview be framed: the proxy leaves its policy alone, and no other page frames', async () => {
    const preview = await proxy(new NextRequest(`${ORIGIN}${FRAMEABLE_PREFIX}variants/abc`));
    expect(preview.headers.get('content-security-policy')).toBeNull();
    const page = await proxy(new NextRequest(`${ORIGIN}/console/messages`));
    expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    const rules = await nextConfig.headers?.();
    const frameRule = rules?.find((rule) => rule.headers.some((h) => h.key === 'X-Frame-Options'));
    expect(frameRule?.headers).toEqual([{ key: 'X-Frame-Options', value: 'DENY' }]);
    const pattern = new RegExp(
      `^${(frameRule?.source ?? '').replace('/:path', '/').replace(/\)$/, ')$')}`,
    );
    expect(pattern.test('/console/messages')).toBe(true);
    expect(pattern.test('/console/preview/variants/abc')).toBe(false);
  });
});

it('says what the emails of a variant led to, and a pause rate only where people paused', () => {
  const results = { sends: 42, fastSignals: 5, harms: 1, pauses: 0 };
  expect(variantResults(results)).toBe('42 sends · 12% fast signals · 2% harm');
  expect(variantResults({ ...results, pauses: 3 })).toBe(
    '42 sends · 12% fast signals · 2% harm · 7% paused',
  );
  expect(variantResults({ sends: 1, fastSignals: 1, harms: 0, pauses: 0 })).toBe(
    '1 send · 100% fast signals · 0% harm',
  );
  expect(variantResults({ sends: 0, fastSignals: 0, harms: 0, pauses: 0 })).toBeNull();
});
