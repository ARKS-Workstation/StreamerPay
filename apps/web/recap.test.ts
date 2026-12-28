import { migrate, streamerRecaps, type ContentItem, type Recap } from '@sp/db';
import { seedStreamer, type SeededStreamer } from '@sp/db/fixtures';
import { seedSale } from '@sp/db/money-fixtures';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import { copyProblems } from '@sp/ui';
import { MONEY_MASK, StreamerSafeProvider } from '@sp/ui/components';
import { formatMoney } from '@sp/ui/format';
import postgres from 'postgres';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ContentRows } from './dashboard-ui/content-rows';
import { RecapCard } from './dashboard-ui/recap-card';
import { contentRow, type RowsOf } from './lib/content';
import type { webSql } from './lib/db';
import { creatorMoney, payoutBarView, type MoneyReader } from './lib/money';
import { recapPayoutLine, recapView } from './lib/recap';

/** The recap of a stream or a video on the dashboard (plan 9.10, design 7.2), without a browser. */

const NOW = new Date('2027-03-10T22:30:00Z');
const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
const HOUR = 60;
const DAY = 24 * HOUR;
const DATES = { locale: 'en-US', timeZone: 'America/New_York', now: NOW };
const OPEN: MoneyReader = { dates: DATES, hide: (value) => value };
const SAFE: MoneyReader = { dates: DATES, hide: () => null };

const RECAP: Recap = {
  ...{ platform: 'twitch', id: '4711471147', title: 'Night one, lights off' },
  ...{ at: new Date('2027-03-10T01:00:00Z'), sales: 3, cents: 2286n, pendingCents: 2286n },
  ...{ heldCents: 0n, later: 0, average: { streams: 5, sales: 1.4, cents: 1067n } },
};
const NONE: Partial<Recap> = { sales: 0, cents: 0n, pendingCents: 0n };

/** What a part of a page holds, tags and labels too. `safe`: with the mode on in the browser. */
const markup = (children: ReactNode, safe = false) =>
  renderToStaticMarkup(createElement(StreamerSafeProvider, { initial: safe, children })).replace(
    /<svg.*?<\/svg>/gs,
    '',
  );
const said = (html: string) =>
  html
    .replace(/<[^>]+>/g, '\n')
    .split(/\n+/)
    .filter((line) => line.trim() !== '');
const card = (recap: Partial<Recap> = {}, reader = OPEN) => {
  const view = recapView({ ...RECAP, ...recap }, reader);
  const payoutLine = '3 more Night Shift sales to your first payout';
  return markup(createElement(RecapCard, { recap: view, payoutLine }), reader === SAFE);
};

describe('the recap card', () => {
  it('says what the last stream sold, beside their average, and how far that is to a payout', () => {
    expect(said(card())).toEqual([
      'Last stream: Night one, lights off',
      ...['Sales', '3', 'your average: ', '1.4'],
      ...['Pending', '$22.86', 'your average: ', '$10.67'],
      '3 more Night Shift sales to your first payout',
    ]);
    expect(copyProblems(said(card()).join(' '))).toEqual([]);
  });

  it('names a video, or a stream without a title by the day it was where they are', () => {
    const heading = (recap: Partial<Recap>) => recapView({ ...RECAP, ...recap }, OPEN).heading;
    expect(heading({ platform: 'youtube', title: 'Part one' })).toBe('Last video: Part one');
    // It is the tenth of March in Europe by then.
    expect(heading({ title: null })).toBe('Last stream: Mar 9');
    // Nothing that turns the letters after it round.
    expect(heading({ title: '\u202Eabc' })).toBe('Last stream: abc');
  });

  it('has no average for a first stream, and one friendly line for none sold', () => {
    expect(said(card({ average: null }))).toEqual([
      'Last stream: Night one, lights off',
      ...['Sales', '3', 'Pending', '$22.86'],
      '3 more Night Shift sales to your first payout',
    ]);
    expect(said(card(NONE))).toEqual([
      'Last stream: Night one, lights off',
      'No sales from this one yet. Sales can arrive for days after a stream.',
      '3 more Night Shift sales to your first payout',
    ]);
  });

  it('has no word of a payout before the first sale of all', () => {
    const none = { recap: recapView({ ...RECAP, ...NONE }, OPEN), payoutLine: null };
    expect(said(markup(createElement(RecapCard, none)))).toEqual([
      'Last stream: Night one, lights off',
      'No sales from this one yet. Sales can arrive for days after a stream.',
    ]);
  });

  it('says when not all of it is pending, and what came later', () => {
    const lines = said(card({ pendingCents: 762n, heldCents: 762n, later: 2 }));
    expect(lines).toContain('Your share');
    expect(lines.slice(-4)).toEqual([
      'Some of it is on hold. Your Money page says why.',
      'Some of it is still pending.',
      '2 more sales came later, through its own link.',
      '3 more Night Shift sales to your first payout',
    ]);
  });

  it('keeps every amount back in streamer-safe mode, on the server and in the browser', () => {
    const view = recapView(RECAP, SAFE);
    expect([view.cents, view.average?.cents]).toEqual([null, null]);
    const [server, browser] = [
      card({}, SAFE),
      markup(
        createElement(RecapCard, { recap: recapView(RECAP, OPEN), payoutLine: 'A line' }),
        true,
      ),
    ];
    for (const html of [server, browser]) {
      expect(html).not.toMatch(/\$\d|22\.86|2286|10\.67|1067/);
      expect(said(html).filter((line) => line === MONEY_MASK)).toHaveLength(2);
      // The counts stay (design 8.1).
      expect(said(html)).toEqual(expect.arrayContaining(['3', 'your average: ', '1.4']));
    }
  });
});

describe('the recap on the row of its stream', () => {
  const OF: RowsOf = {
    ...{ origin: 'https://streamerpay.example', code: 'MAYA', handle: 'maya', hasPage: true },
    games: [{ slug: 'horror', title: 'Night Shift', capsule: null, onSale: true }],
  };
  const STREAM: ContentItem = {
    ...{ platform: 'twitch', id: RECAP.id, title: RECAP.title, at: RECAP.at, live: false },
    ...{ game: { slug: 'horror', title: 'Night Shift' }, link: 'working', sales: 3 },
  };
  const row = (recap: Partial<Recap>, reader = OPEN) => {
    const rows = [contentRow(STREAM, OF, recapView({ ...RECAP, ...recap }, reader))];
    return said(markup(createElement(ContentRows, { rows, dates: DATES, label: 'Yours' })));
  };

  it('has the figures of the card, once there is a sale in them', () => {
    expect(row({}).join(' ')).toContain(
      'Sales in its recap 3 your average:  1.4 Pending $22.86 your average:  $10.67',
    );
    expect(row(NONE).join(' ')).not.toContain('average');
    expect(row({}, SAFE).join(' ')).not.toMatch(/22\.86|10\.67/);
  });
});

describe('the recap against the books', () => {
  const db = useTestDatabase();
  let app: ReturnType<typeof webSql>;
  let maya: SeededStreamer;

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      ...{ prepare: false, max: 2, onnotice: () => undefined },
      connection: { options: '-c role=sp_app' },
    });
    await db.sql`
      UPDATE games SET status = 'on_sale', notify_closed_at = ${at(-90 * DAY)} WHERE slug = 'horror'
    `;
    maya = await seedStreamer(db.sql, 'mossyrook');
    for (const [id, from] of [
      ['before', -9 * DAY],
      ['last', -4 * HOUR],
    ] as const) {
      const [stream] = await db.sql<{ id: string }[]>`
        INSERT INTO streams (creator_id, platform, platform_channel_id, platform_stream_id, game_id,
                             title, started_at, ended_at, evidence)
        VALUES (${maya.creatorId}, 'twitch', '77', ${id},
                (SELECT id FROM games WHERE slug = 'horror'), ${id}, ${at(from)},
                ${at(from + 2 * HOUR)}, '{}')
        RETURNING id
      `;
      await db.sql`
        INSERT INTO recaps (creator_id, stream_id, made_at)
        VALUES (${maya.creatorId}, ${stream?.id ?? ''}, ${at(from + 3 * HOUR)})
      `;
    }
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(() => app.end({ timeout: 5 }));

  it('says the same cents as the summary, and leaves the page when the next stream begins', async () => {
    for (const minute of [-9 * DAY + 5, -4 * HOUR + 5, -4 * HOUR + 9]) {
      await seedSale(db.sql, { code: maya.code, at: at(minute) });
    }
    const look = (now: Date) =>
      creatorMoney(maya.creatorId, { limit: 3, recap: true }, { sql: app, now });
    const { balances, recap, ...rest } = await look(NOW);
    expect(recap).toMatchObject({ id: 'last', sales: 2, average: { sales: 1, streams: 1 } });
    // Everything they have is from these two streams.
    const all = await streamerRecaps(
      app,
      { creatorId: maya.creatorId, now: NOW },
      { ids: ['last', 'before'] },
    );
    const pending = all.reduce((sum, one) => sum + one.pendingCents, 0n);
    expect(pending).toBe(balances.pendingCents);
    const view = recapView(recap ?? RECAP, OPEN);
    const bar = payoutBarView({ balances, ...rest }, OPEN);
    expect(recapPayoutLine(rest, bar)).toBe(bar.label);
    const unsold = { progress: { ...rest.progress, sells: null } };
    expect(recapPayoutLine(unsold, bar)).toBeNull();
    const html = markup(createElement(RecapCard, { recap: view, payoutLine: bar.label }));
    expect(html).toContain(formatMoney(1524n));
    expect(html).toContain(formatMoney(762n));

    expect((await creatorMoney(maya.creatorId, { limit: 3 }, { sql: app, now: NOW })).recap).toBe(
      null,
    );
    await db.sql`
      INSERT INTO streams (creator_id, platform, platform_channel_id, platform_stream_id,
                           started_at, evidence)
      VALUES (${maya.creatorId}, 'twitch', '77', 'next', ${NOW}, '{}')
    `;
    expect((await look(at(1))).recap).toBeNull();
  });
});
