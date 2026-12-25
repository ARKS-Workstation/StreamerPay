import { TURNSTILE_ORIGIN } from '@sp/config';
import { createSessionStore, issueConsoleInvite, migrate, setSwitch } from '@sp/db';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  CONSOLE_NAV,
  CONSOLE_PAGES,
  DASHBOARD_FOOT,
  DASHBOARD_NAV,
  FOOTER_NAV,
  publicNav,
} from './chrome/nav';
import { contentSecurityPolicy } from './lib/security-headers';

/**
 * The bot check's script and frame come from Cloudflare (plan 3.10), so the content security policy
 * opens for them, on the pages that have a form it protects and on no other. Through the real
 * proxy, as the app role.
 */
describe('the policy of a page with a form that the bot check protects', () => {
  const db = useTestDatabase();
  const appUrl = () => {
    const url = new URL(db.url);
    url.searchParams.set('options', '-c role=sp_app');
    return url.toString();
  };
  const clients: { end(options: { timeout: number }): Promise<void> }[] = [];

  beforeAll(async () => {
    await migrate(db.url);
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });
  afterAll(async () => {
    await Promise.all(clients.map((client) => client.end({ timeout: 5 })));
  });

  /** The web app with these settings; returns what it says at a path, its nonce written as `n`. */
  async function server(env: Record<string, string> = {}) {
    vi.resetModules();
    for (const [name, value] of Object.entries({
      APP_ENV: 'test',
      LOG_LEVEL: 'fatal',
      DATABASE_URL: appUrl(),
      TURNSTILE_SITE_KEY: '0x4AAAAAAA000000000000',
      TURNSTILE_SECRET_KEY: '0x4AAAAAAA00000000000000000000000',
      STRIPE_SECRET_KEY: `sk_test_${'0123456789'.repeat(2)}`,
      ...env,
    })) {
      vi.stubEnv(name, value);
    }
    const { proxy } = await import('./proxy');
    clients.push((await import('./lib/db')).webSql());
    return async (path: string, method = 'GET', headers: Record<string, string> = {}) => {
      const response = await proxy(
        new NextRequest(`https://streamerpay.example${path}`, { method, headers }),
      );
      const said = response.headers.get('content-security-policy') ?? '';
      // The page reads the nonce from the same policy on its own request.
      const inside = response.headers.get('x-middleware-request-content-security-policy');
      if (inside !== null) expect(inside).toBe(said);
      return said.replace(/'nonce-[^']+'/g, "'nonce-n'");
    };
  }
  const plain = contentSecurityPolicy('n', false);

  it('opens for the script and its frame, and for nothing else of theirs', async () => {
    const policy = await server();
    const opened = await policy('/games/horror?code=MAYA');
    const directives = (csp: string) =>
      new Map(csp.split('; ').map((one) => [one.split(' ')[0], one]));
    expect(directives(opened).get('script-src')).toBe(
      `${directives(plain).get('script-src')} ${TURNSTILE_ORIGIN}`,
    );
    expect(directives(opened).get('frame-src')).toBe(`frame-src 'self' ${TURNSTILE_ORIGIN}`);
    // Take those two away and it is the policy every page has.
    expect(
      opened
        .replace(` ${TURNSTILE_ORIGIN};`, ';')
        .replace(` frame-src 'self' ${TURNSTILE_ORIGIN};`, ''),
    ).toBe(plain);
    for (const path of ['/games/cozy', '/games/SZR/']) {
      expect(await policy(path), path).toBe(opened);
    }
  });

  it('keeps every other page as it was', async () => {
    const policy = await server();
    for (const path of [
      '/',
      '/games',
      '/games/nope',
      '/games/horror/preview',
      '/c/maya',
      '/join',
      '/dashboard',
      '/console',
      '/notify/confirm?t=x',
      '/unsubscribe?t=x',
      '/privacy',
      '/activate/find',
      '/sign-in/email',
      '/checkout',
      '/checkout/nope',
      // No game is sold yet, so the page leads back to the game's own.
      '/checkout/horror',
      '/checkout/horror/pay',
      '/library/devices',
      '/library/downloads',
    ]) {
      expect(await policy(path), path).toBe(plain);
    }
    // A post that is refused for coming from elsewhere says no more than that either.
    expect(await policy('/games/horror', 'POST')).toBe(plain);
  });

  it('closes again when the game launches, and when it leaves the store', async () => {
    const policy = await server();
    try {
      for (const status of ['on_sale', 'retired']) {
        await db.sql`UPDATE games SET status = ${status} WHERE slug = 'horror'`;
        expect(await policy('/games/horror'), status).toBe(plain);
        expect(await policy('/games/cozy'), status).toContain(TURNSTILE_ORIGIN);
      }
    } finally {
      await db.sql`UPDATE games SET status = 'announced' WHERE slug = 'horror'`;
    }
  });

  it('opens where somebody signs in by email, until they are signed in, and on /activate', async () => {
    const policy = await server();
    const opened = await policy('/games/horror');
    const [user] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES ('b@example.com', 'b@example.com')
      RETURNING id
    `;
    const sessions = createSessionStore(db.sql);
    const { token } = await sessions.signIn({
      userId: user?.id ?? '',
      method: 'email_code',
      presentedToken: null,
    });
    const signedIn = { cookie: `__Host-sp_session=${token}` };
    try {
      await db.sql`UPDATE games SET status = 'on_sale' WHERE slug = 'horror'`;
      expect(await policy('/checkout/horror')).toBe(opened);
      expect(await policy('/checkout/Horror/?sent=x')).toBe(opened);
      // The form is gone once they are signed in, and so is the opening.
      expect(await policy('/checkout/horror', 'GET', signedIn)).toBe(plain);
      expect(await policy('/checkout/cozy')).toBe(plain);
      // The library, and the page after a payment, whether or not the game is still sold.
      for (const path of ['/library', '/checkout/horror/thank-you', '/checkout/cozy/thank-you']) {
        expect(await policy(path), path).toBe(opened);
        expect(await policy(path, 'GET', signedIn), path).toBe(plain);
      }
      // Somebody who is signed in can change accounts here.
      expect(await policy('/activate')).toBe(opened);
      expect(await policy('/activate', 'GET', signedIn)).toBe(opened);
      // Their own account, and writing to support, whatever it is about.
      for (const path of [
        ...['/account', '/account?sent=x', '/help/contact', '/help/contact/not-working?about=x'],
      ]) {
        expect(await policy(path), path).toBe(opened);
        expect(await policy(path, 'GET', signedIn), path).toBe(plain);
      }
      for (const path of ['/help', '/help/refunds', '/help/contacts', '/contact', '/accounts']) {
        expect(await policy(path), path).toBe(plain);
      }

      await sessions.revoke(token);
      expect(await policy('/checkout/horror', 'GET', signedIn)).toBe(opened);
      await db.sql`UPDATE games SET status = 'retired' WHERE slug = 'horror'`;
      expect(await policy('/checkout/horror')).toBe(plain);
    } finally {
      await db.sql`UPDATE games SET status = 'announced' WHERE slug = 'horror'`;
    }
  });

  it('stays closed on the checkout of a site that takes no payments, which has no form', async () => {
    try {
      await db.sql`UPDATE games SET status = 'on_sale' WHERE slug = 'horror'`;
      const unpaid = await server({ STRIPE_SECRET_KEY: '' });
      expect(await unpaid('/checkout/horror')).toBe(plain);
      // A pause can end at any moment, and the form has to work on the first page that has it.
      const owner = { email: 'policy.owner@example.test', now: new Date() };
      const { userId: founderId } = await issueConsoleInvite(db.sql, owner);
      await setSwitch(db.sql, 'checkout:horror', false, { founderId, reason: 'A wrong price' });
      const paused = await server();
      expect(await paused('/checkout/horror')).toContain(TURNSTILE_ORIGIN);
    } finally {
      await db.sql`UPDATE games SET status = 'announced' WHERE slug = 'horror'`;
    }
  });

  it('is why a link to such a page is a plain one: inside another it had that one’s policy', async () => {
    const { hasOwnPolicy } = await import('./lib/own-policy');
    for (const path of [
      ...['/games/horror', '/games/Horror/?code=MAYA', '/c/maya', '/c/maya#games'],
      ...['/checkout/horror', '/checkout/horror/thank-you', '/activate', '/activate?sent=x'],
      ...['/help/contact', '/help/contact?sent=x', '/help/contact/not-working?about=x', '/library'],
      ...['/account', '/account?sent=x'],
    ]) {
      expect(hasOwnPolicy(path), path).toBe(true);
    }
    for (const path of [
      ...['/', '/games', '/#games', '/games/horror/preview', '/c/maya/avatar', '/join'],
      ...['/help', '/help/refunds', '/help/contacts', '/contact', '/terms', '/activate/find'],
      ...['/library/devices', '/account/export', '/accounts'],
    ]) {
      expect(hasOwnPolicy(path), path).toBe(false);
    }
    for (const { href, fresh = false } of [
      ...[...publicNav({ creator: true }), ...publicNav({ creator: false }), ...FOOTER_NAV],
      ...[...DASHBOARD_NAV, ...DASHBOARD_FOOT, ...CONSOLE_NAV, ...CONSOLE_PAGES],
    ]) {
      expect(fresh, href).toBe(hasOwnPolicy(href));
    }
  });

  it('stays closed with no keys, and when the database does not answer', async () => {
    const without = await server({ TURNSTILE_SITE_KEY: '', TURNSTILE_SECRET_KEY: '' });
    for (const path of ['/games/horror', '/checkout/horror', '/activate']) {
      expect(await without(path), path).toBe(plain);
    }
    const alone = await server({ DATABASE_URL: 'postgres://nobody@127.0.0.1:1/none' });
    for (const path of ['/games/horror', '/checkout/horror']) {
      expect(await alone(path), path).toBe(plain);
    }
  });

  it('follows the UI checks’ stand-in, which production refuses', async () => {
    const policy = await server({ TURNSTILE_ORIGIN: 'http://localhost:3154/' });
    expect(await policy('/games/horror')).toContain("frame-src 'self' http://localhost:3154;");
    expect(await policy('/games/horror')).not.toContain(TURNSTILE_ORIGIN);
    const { botCheckWidget } = await import('./lib/bot-check');
    expect(botCheckWidget()).toEqual({
      siteKey: '0x4AAAAAAA000000000000',
      script: 'http://localhost:3154/turnstile/v0/api.js?render=explicit',
    });
  });

  it('loads Cloudflare’s script from its own address, as they ask', async () => {
    await server();
    const { botCheckWidget } = await import('./lib/bot-check');
    expect(botCheckWidget()?.script).toBe(
      'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit',
    );
  });
});
