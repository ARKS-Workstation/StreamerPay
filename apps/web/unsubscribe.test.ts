import { performance } from 'node:perf_hooks';

import { migrate, recipientState, suppressionReason } from '@sp/db';
import {
  generateKeyEntry,
  MESSAGE_KINDS,
  normalizeEmail,
  parseKeyring,
  unsubscribeLinks,
  unsubscribeToken,
  type MessageKind,
} from '@sp/domain';
import { BaseLayout, renderEmail } from '@sp/emails';
import { createMailer, memoryTransport, type EmailMessage } from '@sp/integrations';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { createElement } from 'react';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { unsubscribeRoutes } from './lib/unsubscribe';

const ORIGIN = 'https://streamerpay.example';
const company = {
  legalName: 'StreamerPay Games AB',
  postalAddress: 'Storgatan 1, 111 22 Stockholm, Sweden',
};
const senders = {
  transactional: 'StreamerPay <hello@mail.streamerpay.example>',
  lead: 'StreamerPay <hello@news.streamerpay.example>',
};
const sealing = parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS');
const otherKeys = parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS');
const ALL_KINDS = Object.keys(MESSAGE_KINDS) as MessageKind[];

/** Polls until `check` holds, at most `limitMs`; returns how long it took. */
async function within(limitMs: number, check: () => Promise<boolean>): Promise<number> {
  const started = performance.now();
  while (!(await check())) {
    if (performance.now() - started > limitMs) throw new Error(`not within ${limitMs} ms`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return performance.now() - started;
}

/**
 * Unsubscribe links and the one-click POST (plan 3.7, 11.2, design 7.3), through the route
 * handlers the pages post to, on a real database as the app role.
 */
describe('unsubscribe (plan 3.7, 11.2)', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  const routes = () => unsubscribeRoutes(() => ({ sql: app, sealing }));

  /** One message of each kind, as the send pipeline would make it, for `address`. */
  async function messageOf(kind: MessageKind, address: string, step: string) {
    const links = unsubscribeLinks(ORIGIN, unsubscribeToken(sealing, address));
    const commercial = MESSAGE_KINDS[kind].category !== null;
    const { html, text } = await renderEmail(
      createElement(BaseLayout, {
        company,
        unsubscribeUrl: commercial ? links.page : null,
        subject: `A ${kind} message`,
        preheader: `A ${kind} message`,
        children: `The ${kind} message.`,
      }),
    );
    const message: EmailMessage = {
      kind,
      to: address,
      subject: `A ${kind} message`,
      html,
      text,
      idempotencyKey: `${kind}:${step}:${address}`,
      ...(commercial ? { unsubscribeUrl: links.page, oneClickUrl: links.oneClick } : {}),
    };
    return message;
  }

  /** Sends every kind to `address`; returns the kinds that went. */
  async function sendEveryKind(address: string, step: string): Promise<MessageKind[]> {
    const transport = memoryTransport();
    const mailer = createMailer({
      transport,
      senders,
      company,
      recipient: (email) => recipientState(app, email),
    });
    const sent: MessageKind[] = [];
    for (const kind of ALL_KINDS) {
      const result = await mailer.send(await messageOf(kind, address, step));
      if (result.status === 'sent') sent.push(kind);
    }
    expect(transport.sent).toHaveLength(sent.length);
    return sent;
  }

  const oneClickPost = (url: string) =>
    new Request(url, {
      method: 'POST',
      // As a mail provider sends it: no origin, no cookies, the RFC 8058 body.
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'List-Unsubscribe=One-Click',
    });
  const formPost = (path: string, fields: Record<string, string>) =>
    new Request(`${ORIGIN}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: ORIGIN },
      body: new URLSearchParams(fields).toString(),
    });
  const addLead = (email: string, status = 'in_sequence') => db.sql`
    INSERT INTO leads (email, email_normalized, import_batch_id, mx_ok, status)
    VALUES (${email}, ${normalizeEmail(email)}, '01900000-0000-7000-8000-0000000000b1', true,
            ${status})
  `;
  /** Puts an address on a game's notify-me list, as a confirmed sign-up. */
  let signups = 0;
  const joinLaunchList = (email: string) => db.sql`
    INSERT INTO notify_signups (game_id, email, email_normalized, confirm_token_hash,
                                consent_version, confirmed_at)
    SELECT id, ${email.toLowerCase()}, ${normalizeEmail(email)},
           ${(signups += 1).toString().padStart(64, '0')}, 1, now()
    FROM games WHERE slug = 'horror'
  `;
  const leadStatus = async (email: string) =>
    (
      await db.sql<{ status: string }[]>`
        SELECT status FROM leads WHERE email_normalized = ${normalizeEmail(email)}
      `
    )[0]?.status;

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  }, DATABASE_HOOK_TIMEOUT_MS);

  afterAll(async () => {
    await app.end({ timeout: 5 });
  });

  it('AT-42 One-click unsubscribe suppresses within a minute; afterwards only receipts and payout notices are sent', async () => {
    // A lead in the sequence; the mail goes to the address as they typed it on the form.
    await addLead('maya.streams@gmail.com');
    const address = 'Maya.Streams+news@gmail.com';
    await joinLaunchList(address);
    expect(await sendEveryKind(address, 'before')).toEqual(ALL_KINDS);

    // The mail provider's one-click POST to the List-Unsubscribe URL.
    const { oneClick } = unsubscribeLinks(ORIGIN, unsubscribeToken(sealing, address));
    const started = performance.now();
    const response = await routes().oneClick(oneClickPost(oneClick));
    expect(response.status).toBe(200);
    expect(response.headers.get('location')).toBeNull();
    // Seen from another connection, as the send pipeline would see it: measured, not assumed.
    await within(60_000, async () => (await suppressionReason(db.sql, address)) === 'unsubscribe');
    expect(performance.now() - started).toBeLessThan(60_000);
    expect(await leadStatus(address)).toBe('unsubscribed');

    // Afterwards, of the mail we send unprompted, only receipts and payout notices go.
    const sent = await sendEveryKind(address, 'after');
    const unprompted: MessageKind[] = [
      'lead',
      'launch',
      'playtest_invite',
      'nudge',
      'invite_ask',
      'recap',
      'receipt',
      'payout_notice',
    ];
    expect(sent.filter((kind) => unprompted.includes(kind))).toEqual(['receipt', 'payout_notice']);
    // What the person asks for at that moment (an answer from support, a sign-in code, a
    // confirmation), notices that protect their account or are about it, and founder alerts still go
    // (recorded in PROGRESS for sign-off).
    expect(sent.filter((kind) => !unprompted.includes(kind))).toEqual([
      'support',
      'sign_in_code',
      'confirm',
      'security_notice',
      'account_notice',
      'founder_alert',
    ]);
  });

  it('never unsubscribes on a GET: the one-click URL opens the page with the button', async () => {
    const address = 'scanner.target@example.test';
    await addLead(address);
    const { oneClick, page } = unsubscribeLinks(ORIGIN, unsubscribeToken(sealing, address));
    const response = routes().oneClickGet(new Request(oneClick));
    expect(response.status).toBe(303);
    expect(`${ORIGIN}${response.headers.get('location') ?? ''}`).toBe(page);
    expect(await suppressionReason(db.sql, address)).toBeNull();
    expect(await leadStatus(address)).toBe('in_sequence');
  });

  it("unsubscribes from the page's button and opens the preferences", async () => {
    const address = 'button.press@example.test';
    const token = unsubscribeToken(sealing, address);
    const response = await routes().confirm(formPost('/unsubscribe/confirm', { t: token }));
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(
      `/unsubscribe/preferences?t=${encodeURIComponent(token)}`,
    );
    expect(await recipientState(db.sql, address)).toMatchObject({
      suppression: 'unsubscribe',
      preferences: { lead_mail: false, nudges: false, recaps: false },
      paused: false,
      onLaunchList: false,
    });
    const [row] = await db.sql<{ source: string }[]>`
      SELECT source FROM suppressions WHERE email_normalized = ${normalizeEmail(address)}
    `;
    expect(row?.source).toBe('unsubscribe_link');
  });

  it('turns a kind back on from the preferences, and only that kind', async () => {
    const address = 'changed.mind@example.test';
    const token = unsubscribeToken(sealing, address);
    await routes().oneClick(oneClickPost(unsubscribeLinks(ORIGIN, token).oneClick));
    const response = await routes().savePreferences(
      formPost('/unsubscribe/preferences/save', { t: token, recaps: 'on' }),
    );
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(
      `/unsubscribe/preferences?t=${encodeURIComponent(token)}&saved=1`,
    );
    const sent = await sendEveryKind(address, 'prefs');
    expect(sent).toContain('recap');
    for (const kind of ['lead', 'launch', 'playtest_invite', 'nudge', 'invite_ask'] as const) {
      expect(sent).not.toContain(kind);
    }
    // The suppression stays: the app never lifts one.
    expect(await suppressionReason(db.sql, address)).toBe('unsubscribe');
  });

  it('saves only the switches that were changed on the page', async () => {
    // The page as it was opened: `was` says which switches were on.
    const save = (token: string, was: string, on: string[]) =>
      routes().savePreferences(
        formPost('/unsubscribe/preferences/save', {
          t: token,
          was,
          ...Object.fromEntries(on.map((name) => [name, 'on'])),
        }),
      );

    // Unsubscribed, and signed up for a launch since. The page shows every switch off; turning
    // Recaps on leaves the launch email they asked for alone.
    const viewer = 'viewer.again@example.test';
    const viewerToken = unsubscribeToken(sealing, viewer);
    await routes().confirm(formPost('/unsubscribe/confirm', { t: viewerToken }));
    await joinLaunchList(viewer);
    await save(viewerToken, '', ['recaps']);
    const sent = await sendEveryKind(viewer, 'recaps-on');
    expect(sent.filter((kind) => MESSAGE_KINDS[kind].category !== null)).toEqual([
      'launch',
      'recap',
    ]);

    // A page left open in another tab does not turn back on what one click has stopped since.
    const other = 'two.tabs@example.test';
    const otherToken = unsubscribeToken(sealing, other);
    await routes().oneClick(oneClickPost(unsubscribeLinks(ORIGIN, otherToken).oneClick));
    await save(otherToken, 'lead_mail nudges recaps', ['lead_mail', 'nudges']);
    expect((await recipientState(db.sql, other)).preferences).toEqual({
      lead_mail: false,
      nudges: false,
      recaps: false,
    });
  });

  it('keeps a stricter suppression: after a bounce, nothing goes, receipts included', async () => {
    const address = 'gone.away@example.test';
    await db.sql`
      INSERT INTO suppressions (email_normalized, reason, source)
      VALUES (${normalizeEmail(address)}, 'bounce', 'resend:evt_1')
    `;
    const token = unsubscribeToken(sealing, address);
    expect(
      (await routes().oneClick(oneClickPost(unsubscribeLinks(ORIGIN, token).oneClick))).status,
    ).toBe(200);
    await routes().savePreferences(
      formPost('/unsubscribe/preferences/save', {
        t: token,
        lead_mail: 'on',
        nudges: 'on',
        recaps: 'on',
      }),
    );
    expect(await suppressionReason(db.sql, address)).toBe('bounce');
    expect(await sendEveryKind(address, 'bounced')).toEqual([]);
  });

  it('is idempotent: a second one-click changes nothing more', async () => {
    const address = 'twice@example.test';
    const { oneClick } = unsubscribeLinks(ORIGIN, unsubscribeToken(sealing, address));
    expect((await routes().oneClick(oneClickPost(oneClick))).status).toBe(200);
    expect((await routes().oneClick(oneClickPost(oneClick))).status).toBe(200);
    const rows = await db.sql`
      SELECT 1 FROM suppressions WHERE email_normalized = ${normalizeEmail(address)}
    `;
    expect(rows).toHaveLength(1);
  });

  it('refuses a link that is not ours: forged, cut short or from another key', async () => {
    const address = 'not.mine@example.test';
    const good = unsubscribeToken(sealing, address);
    const forged = unsubscribeToken(otherKeys, address);
    for (const token of [forged, good.slice(0, -4), '1.short', '']) {
      const oneClick = await routes().oneClick(
        oneClickPost(`${ORIGIN}/unsubscribe/one-click?t=${encodeURIComponent(token)}`),
      );
      expect(oneClick.status).toBe(404);
      const confirm = await routes().confirm(formPost('/unsubscribe/confirm', { t: token }));
      expect(confirm.headers.get('location')).toBe('/unsubscribe');
      const save = await routes().savePreferences(
        formPost('/unsubscribe/preferences/save', { t: token, recaps: 'on' }),
      );
      expect(save.headers.get('location')).toBe('/unsubscribe');
    }
    expect(await suppressionReason(db.sql, address)).toBeNull();
  });
});
