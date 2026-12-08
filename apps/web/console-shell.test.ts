import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { createSessionStore, issueConsoleInvite, migrate, type SessionStore } from '@sp/db';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { CONSOLE_SECTION_SLUGS, PLANNED_SECTIONS } from './chrome/console-sections';
import { CONSOLE_NAV } from './chrome/nav';
import { consoleViewer } from './lib/console-viewer';

const PROGRESS = readFileSync(join(import.meta.dirname, '..', '..', 'docs', 'PROGRESS.md'), 'utf8');

describe('the console sidebar’s sections (plan 14.2)', () => {
  it('has a page for every section: built, or saying which task brings it', () => {
    expect(CONSOLE_SECTION_SLUGS).toHaveLength(CONSOLE_NAV.length);
    for (const slug of CONSOLE_SECTION_SLUGS) {
      const built = existsSync(
        join(import.meta.dirname, 'app', 'console', '(shell)', slug, 'page.tsx'),
      );
      // Exactly one of the two: a built section leaves the planned list.
      expect({ slug, built, planned: slug in PLANNED_SECTIONS }).toEqual({
        slug,
        built,
        planned: !built,
      });
    }
    for (const [slug, planned] of Object.entries(PLANNED_SECTIONS)) {
      const label = CONSOLE_NAV.find((item) => item.href === `/console/${slug}`)?.label;
      expect({ slug, label: planned.label }).toEqual({ slug, label });
    }
  });

  it('names tasks that exist in the tracker and are still to do', () => {
    for (const [slug, planned] of Object.entries(PLANNED_SECTIONS)) {
      const tasks = planned.arrives.match(/M\d[a-z]?\.\d+[a-z]?/g) ?? [];
      expect({ slug, tasks: tasks.length > 0 }).toEqual({ slug, tasks: true });
      for (const task of tasks) {
        const line = PROGRESS.split('\n').find((l) => l.includes(`**${task}**`)) ?? '';
        // Once the task is ticked, its section is built and leaves PLANNED_SECTIONS.
        expect({ slug, task, open: line.startsWith('- [ ]') }).toEqual({ slug, task, open: true });
      }
    }
  });
});

describe('who a console page renders for (plan 3.4 Auth, 3.9)', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  let sessions: SessionStore;
  const ids = { founder: '', buyer: '' };

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      prepare: false,
      max: 2,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    sessions = createSessionStore(app);
    ids.founder = (
      await issueConsoleInvite(db.sql, { email: 'owner@example.test', now: new Date() })
    ).userId;
    const [buyer] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized)
      VALUES ('buyer@example.test', 'buyer@example.test') RETURNING id
    `;
    ids.buyer = buyer?.id ?? '';
  }, DATABASE_HOOK_TIMEOUT_MS);

  afterAll(async () => {
    await app.end({ timeout: 5 });
  });

  const cookie = async (userId: string, method: 'passkey' | 'email_code') =>
    new Headers({
      cookie: `__Host-sp_session=${(await sessions.signIn({ userId, method })).token}`,
    });

  it('is a founder signed in with a passkey, with their passkeys counted', async () => {
    const viewer = await consoleViewer(await cookie(ids.founder, 'passkey'), {
      sql: app,
      sessions,
    });
    expect(viewer?.founder).toEqual({ userId: ids.founder, email: 'owner@example.test' });
    expect(viewer?.passkeys).toBe(0);
  });

  it('is nobody without a session, with another kind of session, or for a non-founder', async () => {
    expect(await consoleViewer(new Headers(), { sql: app, sessions })).toBeNull();
    expect(
      await consoleViewer(await cookie(ids.founder, 'email_code'), { sql: app, sessions }),
    ).toBeNull();
    expect(
      await consoleViewer(await cookie(ids.buyer, 'passkey'), { sql: app, sessions }),
    ).toBeNull();
  });

  it('is nobody once the founder’s account is deleted', async () => {
    const headers = await cookie(ids.founder, 'passkey');
    await db.sql`UPDATE users SET deleted_at = now() WHERE id = ${ids.founder}`;
    expect(await consoleViewer(headers, { sql: app, sessions })).toBeNull();
  });
});
