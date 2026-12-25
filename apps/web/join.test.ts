import { migrate } from '@sp/db';
import { generateKeyEntry, leadToken, parseKeyring } from '@sp/domain';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { joinPage, joinRoutes, signInStart } from './lib/join';

const ORIGIN = 'https://streamerpay.example';
const sealing = parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS');
const otherKeys = parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS');

/**
 * `/join/start` (plan 11.2, 11.7, T34, P26) on a real database as the app role: a press of a
 * sign-in button is recorded for the lead its token names, once, and goes on to the platform's
 * sign-in with the token and the referral code; anything else is carried nowhere and recorded
 * nowhere. Engagement itself waits for the completed sign-in.
 */
describe('/join/start (plan 11.2)', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  const NOW = new Date('2027-01-10T12:00:00Z');
  const routes = () => joinRoutes(() => ({ sql: app, sealing, origin: ORIGIN, clock: () => NOW }));
  /** A press on `/join`, which every browser of today says it is. */
  const press = (
    fields: Record<string, string>,
    says: Record<string, string> = { 'sec-fetch-site': 'same-origin' },
  ) =>
    routes().start(
      new Request(`${ORIGIN}/join/start`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', ...says },
        body: new URLSearchParams(fields).toString(),
      }),
    );
  let leadId = '';
  let messageId = '';

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    const [lead] = await db.sql<{ id: string }[]>`
      INSERT INTO leads (email, email_normalized, import_batch_id, mx_ok, status)
      VALUES ('lead@example.com', 'lead@example.com', gen_random_uuid(), true, 'in_sequence')
      RETURNING id
    `;
    leadId = lead?.id ?? '';
    const [message] = await db.sql<{ id: string }[]>`
      INSERT INTO messages (recipient, lead_id, kind, sequence_step, template_id, idempotency_key,
                            sent_at)
      VALUES ('lead@example.com', ${leadId}, 'sequence', 1, 'lead.e1', ${`sequence:${leadId}:1`},
              ${NOW})
      RETURNING id
    `;
    messageId = message?.id ?? '';
  }, DATABASE_HOOK_TIMEOUT_MS);

  afterAll(async () => {
    await app.end({ timeout: 5 });
  });

  const pressed = () =>
    db.sql`SELECT 1 FROM funnel_events WHERE subject_id = ${leadId} AND event = 'lead.join_clicked'`;
  const engaged = () =>
    db.sql`SELECT 1 FROM funnel_events WHERE subject_id = ${leadId} AND event = 'lead.engaged'`;

  it('records the press once and starts the platform’s sign-in with the token and code', async () => {
    const token = leadToken(sealing, { leadId, messageId });
    const response = await press({ provider: 'twitch', t: token, ref: 'maya' });
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(
      `/join/go?provider=twitch&t=${encodeURIComponent(token)}&ref=MAYA`,
    );
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await pressed()).toHaveLength(1);
    // Not yet engaged: that is a completed sign-in (11.7).
    expect(await engaged()).toHaveLength(0);
    const again = await press({ provider: 'google', t: token });
    expect(again.headers.get('location')).toBe(
      `/join/go?provider=google&t=${encodeURIComponent(token)}`,
    );
    expect(await pressed()).toHaveLength(1);
  });

  it('names the page that asked for the sign-in, when it is one of ours', async () => {
    const response = await press({ provider: 'google', back: 'activate' });
    expect(response.headers.get('location')).toBe('/join/go?provider=google&back=activate');
    const library = await press({ provider: 'twitch', back: 'library' });
    expect(library.headers.get('location')).toBe('/join/go?provider=twitch&back=library');
    const account = await press({ provider: 'twitch', back: 'account' });
    expect(account.headers.get('location')).toBe('/join/go?provider=twitch&back=account');
    const elsewhere = await press({ provider: 'google', back: 'https://evil.example' });
    expect(elsewhere.headers.get('location')).toBe('/join/go?provider=google');
    expect(signInStart('google', { token: null, ref: null, returnTo: 'activate' })).toBe(
      '/auth/google?back=activate',
    );
  });

  it('signs in without a lead for a plain, forged or foreign token, recording nothing', async () => {
    const [before] = await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM funnel_events`;
    for (const t of [
      '',
      'nonsense',
      '1.' + 'A'.repeat(60),
      leadToken(otherKeys, { leadId, messageId }),
    ]) {
      const response = await press({ provider: 'twitch', t, ref: 'not a code!' });
      expect(response.status).toBe(303);
      expect(response.headers.get('location')).toBe('/join/go?provider=twitch');
    }
    const [after] = await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM funnel_events`;
    expect(after?.n).toBe(before?.n);
  });

  it('refuses a press without a platform, or one that is not a form', async () => {
    expect((await press({ provider: 'facebook' })).status).toBe(400);
    expect((await press({})).status).toBe(400);
    const json = await routes().start(
      new Request(`${ORIGIN}/join/start`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"provider":"twitch"}',
      }),
    );
    expect(json.status).toBe(415);
  });

  it('carries an invite’s code in capitals, and nothing that cannot be a code', async () => {
    const carried = async (ref: string) =>
      (await press({ provider: 'google', ref })).headers.get('location');
    expect(await carried(' maya_2 ')).toBe('/join/go?provider=google&ref=MAYA_2');
    for (const junk of ['ab', 'a'.repeat(21), 'MAYA-PLAYS', 'maß', '', 'x&back=activate']) {
      expect(await carried(junk), junk).toBe('/join/go?provider=google');
    }
    const invite = { token: null, ref: 'MAYA' };
    expect(signInStart('google', invite)).toBe('/auth/google?ref=MAYA');
    expect(joinPage(invite)).toBe('/join?ref=MAYA');
    expect(joinPage({ token: null, ref: null })).toBe('/join');
  });

  it('leaves the invite behind rather than go in a circle, in a browser that never says where it comes from', async () => {
    const invite = { provider: 'twitch', ref: 'MAYA' };
    const goes = async (says: Record<string, string>) =>
      (await press(invite, says)).headers.get('location');
    // The next two steps ask the same of it, and would send it back to `/join` again and again.
    expect(await goes({ origin: ORIGIN })).toBe('/join/go?provider=twitch');
    // An address that only begins as ours does is not a page of ours.
    expect(await goes({ origin: ORIGIN, referer: `${ORIGIN}.evil.example/join` })).toBe(
      '/join/go?provider=twitch',
    );
    // Safari before 2023 names the page alone, which is enough for all of them.
    expect(await goes({ origin: ORIGIN, referer: `${ORIGIN}/join?ref=MAYA` })).toBe(
      '/join/go?provider=twitch&ref=MAYA',
    );
  });
});
