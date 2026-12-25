import { migrate, saveDashboardSetting } from '@sp/db';
import { seedStreamer } from '@sp/db/fixtures';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import { copyProblems } from '@sp/ui';
import postgres from 'postgres';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { CallCard } from './dashboard-ui/call-card';
import { callOffer } from './lib/call-offer';

/** The offer of a call with a founder on Home (plan 9.1, T35, P35; design 7.2), as the app. */
describe('the offer of a call', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  const URL = 'https://calls.example.com/founder';

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      ...{ prepare: false, max: 2, onnotice: () => undefined },
      connection: { options: '-c role=sp_app' },
    });
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(() => app.end({ timeout: 5 }));

  it('is there for whom it is meant, and only while there is a page to book one', async () => {
    const { creatorId } = await seedStreamer(db.sql, 'mossyrook');
    const offered = (url: string | null = URL) => callOffer(creatorId, { sql: app, url });
    await db.sql`UPDATE creators SET tier = 'full' WHERE id = ${creatorId}`;
    expect(await offered()).toBeNull();
    await db.sql`
      INSERT INTO channels (creator_id, platform, platform_channel_id, display_name, verified_via,
                            followers, followers_at)
      VALUES (${creatorId}, 'twitch', '640001', 'MossyRook', 'oauth', 1000, now())
    `;
    expect(await offered()).toBe(URL);
    expect(await offered(null)).toBeNull();
    // Nor does the app of the tests know of such a page by itself.
    expect(await callOffer(creatorId, { sql: app })).toBeNull();
    await saveDashboardSetting(app, creatorId, 'callOffer', false, new Date());
    expect(await offered()).toBeNull();
  });

  it('leads to that page, says that it is optional, and can be closed', () => {
    const card = renderToStaticMarkup(createElement(CallCard, { url: URL }));
    expect(card).toContain(`href="${URL}"`);
    expect(card).toContain('Book a 15-20 minute call');
    expect(card).toContain('It’s optional');
    expect(card).toMatch(/<button[^>]*aria-label="Close this offer"/);
    expect(copyProblems(card.replace(/<[^>]+>/g, ' '))).toEqual([]);
  });
});
