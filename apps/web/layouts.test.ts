import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { createSessionStore, migrate, type SessionStore, type SwitchReader } from '@sp/db';
import { LIBRARY_PATH } from '@sp/domain';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { EnvironmentStrip } from './chrome/environment-strip';
import { CONSOLE_NAV, DASHBOARD_NAV, DASHBOARD_TABS, isCurrent, publicNav } from './chrome/nav';
import { readStatusBanner } from './chrome/status-banner';
import { readersCode } from './lib/creator';
import { currentViewer, SIGNED_OUT } from './lib/viewer';

describe('layout navigation (design 5.2, 7.3, plan 14.2)', () => {
  it('marks a link current on its page and its sub-pages, a section root only on itself', () => {
    expect(isCurrent('/dashboard/money', '/dashboard/money')).toBe(true);
    expect(isCurrent('/dashboard/money', '/dashboard/money/')).toBe(true);
    expect(isCurrent('/dashboard/money', '/dashboard/money/payouts')).toBe(true);
    expect(isCurrent('/dashboard/money', '/dashboard/moneybags')).toBe(false);
    expect(isCurrent('/dashboard', '/dashboard', '/dashboard')).toBe(true);
    expect(isCurrent('/dashboard', '/dashboard/money', '/dashboard')).toBe(false);
    expect(isCurrent('/', '/help')).toBe(false);
    expect(isCurrent('/#games', '/')).toBe(false);
  });

  it('says For streamers to visitors and Dashboard to a signed-in creator', () => {
    expect(publicNav({ creator: false }).map((l) => [l.label, l.href])).toEqual([
      ['Games', '/#games'],
      ['For streamers', '/join'],
      ['Help', '/help'],
      ['Library', LIBRARY_PATH],
    ]);
    expect(publicNav({ creator: true })[1]).toEqual({ href: '/dashboard', label: 'Dashboard' });
    // A sign-in needs its own page policy, which only a new document gets.
    expect(publicNav({ creator: false }).filter(({ fresh }) => fresh)).toHaveLength(1);
  });

  it('lists the dashboard and console sections in the design’s order', () => {
    expect(DASHBOARD_NAV.map((l) => l.label)).toEqual([
      'Home',
      'Money',
      'Content',
      'Tools',
      'Invite',
      'Settings',
    ]);
    expect(DASHBOARD_NAV.slice(0, DASHBOARD_TABS).map((l) => l.label)).toEqual([
      'Home',
      'Money',
      'Content',
      'Tools',
    ]);
    expect(CONSOLE_NAV.map((l) => l.label)).toEqual([
      'Queue',
      'Leads',
      'Creators',
      'Releases',
      'Games',
      'Disputes',
      'Payouts',
      'Reconciliation',
      'Messages',
      'Metrics',
      'Kill switches',
      'Settings',
      'Audit log',
    ]);
    for (const item of [...DASHBOARD_NAV, ...CONSOLE_NAV]) expect(item.icon).toBeTruthy();
  });
});

describe('the dashboard is for signed-in creators (plan 9.1)', () => {
  it('has no page that does not ask who it is for', () => {
    const folder = path.join(import.meta.dirname, 'app', 'dashboard');
    const pages = readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter(
      (file) => path.basename(file) === 'page.tsx',
    );
    expect(pages).toContain('page.tsx');
    // A layout is not enough: Next.js does not run it again on every visit to a page inside it.
    const open = pages.filter(
      (file) => !readFileSync(path.join(folder, file), 'utf8').includes('await dashboardCreator()'),
    );
    expect(open).toEqual([]);
  });
});

describe('environment strip (design 7.2 Ops console)', () => {
  const render = (environment: 'development' | 'test' | 'staging' | 'production') =>
    renderToStaticMarkup(createElement(EnvironmentStrip, { environment }));

  it('reads STAGING on staging and shows nothing in production', () => {
    expect(render('staging')).toContain('>STAGING<');
    expect(render('development')).toContain('>DEVELOPMENT<');
    expect(render('production')).toBe('');
  });
});

describe('status banner read (plan 3.8)', () => {
  const reader = (statusBanner: SwitchReader['statusBanner']): SwitchReader => ({
    isPaused: async () => false,
    signupsOpen: async () => true,
    statusBanner,
  });

  it('passes the stored banner on', async () => {
    const banner = { message: 'Payouts are late today.', level: 'warning' as const, link: null };
    expect(await readStatusBanner(reader(async () => banner))).toEqual(banner);
    expect(await readStatusBanner(reader(async () => null))).toBeNull();
  });

  it('shows no banner, rather than failing the page, when the switches cannot be read', async () => {
    const failing = reader(async () => {
      throw new Error('connection refused');
    });
    expect(await readStatusBanner(failing)).toBeNull();
  });
});

describe('the viewer a layout renders for (design 7.3)', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  let sessions: SessionStore;
  const ids = { buyer: '', creator: '', closed: '' };

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      prepare: false,
      max: 2,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    sessions = createSessionStore(app);
    const user = async (email: string) => {
      const [row] = await db.sql<{ id: string }[]>`
        INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
      `;
      return row?.id ?? '';
    };
    ids.buyer = await user('buyer@example.test');
    ids.creator = await user('maya@example.test');
    ids.closed = await user('gone@example.test');
    await db.sql`INSERT INTO creators (user_id, handle) VALUES (${ids.creator}, 'maya')`;
    await db.sql`
      INSERT INTO creators (user_id, handle, status) VALUES (${ids.closed}, 'gone', 'closed')
    `;
  }, DATABASE_HOOK_TIMEOUT_MS);

  afterAll(async () => {
    await app.end({ timeout: 5 });
  });

  const cookieFor = async (userId: string, method: 'email_code' | 'twitch') =>
    new Headers({
      cookie: `__Host-sp_session=${(await sessions.signIn({ userId, method })).token}`,
    });

  it('is signed out without a session cookie, or with one that names no session', async () => {
    expect(await currentViewer(new Headers(), { sql: app, sessions })).toEqual(SIGNED_OUT);
    const forged = new Headers({ cookie: `__Host-sp_session=${'a'.repeat(43)}` });
    expect(await currentViewer(forged, { sql: app, sessions })).toEqual(SIGNED_OUT);
  });

  it('is signed in, not a creator, for a buyer', async () => {
    const headers = await cookieFor(ids.buyer, 'email_code');
    expect(await currentViewer(headers, { sql: app, sessions })).toEqual({
      signedIn: true,
      creator: false,
    });
  });

  it('is a creator for a creator’s session, and not once the creator account is closed', async () => {
    expect(
      await currentViewer(await cookieFor(ids.creator, 'twitch'), { sql: app, sessions }),
    ).toEqual({ signedIn: true, creator: true });
    expect(
      await currentViewer(await cookieFor(ids.closed, 'twitch'), { sql: app, sessions }),
    ).toEqual({ signedIn: true, creator: false });
  });

  it('renders as signed out when the database cannot answer', async () => {
    const broken: SessionStore = {
      ...sessions,
      read: async () => {
        throw new Error('connection refused');
      },
    };
    const headers = await cookieFor(ids.creator, 'twitch');
    expect(await currentViewer(headers, { sql: app, sessions: broken })).toEqual(SIGNED_OUT);
    expect(await readersCode(headers, { sql: app, sessions: broken })).toBeNull();
  });

  it('knows a creator’s code once it works, for a page that anyone can open', async () => {
    const read = async (userId: string) =>
      readersCode(await cookieFor(userId, 'twitch'), { sql: app, sessions });
    expect(await readersCode(new Headers(), { sql: app, sessions })).toBeNull();
    expect(await read(ids.buyer)).toBeNull();
    expect(await read(ids.creator)).toBeNull();
    await db.sql`
      INSERT INTO creator_codes (creator_id, code, is_primary)
      SELECT id, 'MAYA', true FROM creators WHERE user_id = ${ids.creator}
    `;
    // Nobody can use it before they have pressed "I agree" (Creator Terms 1.7).
    expect(await read(ids.creator)).toBeNull();
    await db.sql`
      INSERT INTO terms_acceptances (user_id, document, version)
      VALUES (${ids.creator}, 'creator', '0.1')
    `;
    expect(await read(ids.creator)).toMatchObject({ code: 'MAYA', handle: 'maya' });
  });
});
