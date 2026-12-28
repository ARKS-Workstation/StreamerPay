import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  accountNews,
  announceNews,
  NEWS_TEMPLATE_ID,
  newsAudience,
  newsMail,
  tellAboutNews,
  type AccountNewsError,
  type NewsSubject,
} from './account-news';
import { closeAccount, emptyDeletedAccounts } from './closing';
import { seedOrder } from './fixtures';
import type { TransactionalQueue } from './messages';
import { creatorNotices } from './notices';
import { personOf } from './people';
import { personHistory } from './person-history';
import { atOnce, seedCreator, useMigratedDatabase } from './test-helpers';

/** News for everybody with an account (M2.42; Privacy Policy 25.2, Buyer Terms 24.4), as the app. */
describe('what people with an account hear before it starts', () => {
  const db = useMigratedDatabase();
  const NOW = new Date('2027-01-10T15:00:00Z');
  const at = (days: number) => new Date(NOW.getTime() + days * 86_400_000);
  const day = (days: number) => at(days).toISOString().slice(0, 10);
  let app: postgres.Sql;
  let founderId = '';
  let n = 0;
  /** The address whose email cannot be queued. */
  let stuck = '';
  let sent: { priority: number }[] = [];
  const queue: TransactionalQueue = {
    send: async (_name, { payload }, tx, priority = 0) => {
      const { messageId } = payload as { messageId: string };
      const [row] = await tx`SELECT recipient FROM messages WHERE id = ${messageId}`;
      if (row?.recipient === stuck) throw new Error('the queue is down');
      sent.push({ priority });
      return 'job';
    },
  };

  beforeAll(async () => {
    app = postgres(db.url, {
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    ({ userId: founderId } = await seedCreator(db.sql, 'ada'));
    await db.sql`INSERT INTO founders (user_id) VALUES (${founderId})`;
  });
  afterAll(() => app.end({ timeout: 5 }));
  beforeEach(async () => {
    n += 1;
    [stuck, sent] = ['', []];
    // Each test starts with people and news of its own.
    await db.sql`DELETE FROM messages WHERE news_id IS NOT NULL`;
    await db.sql`DELETE FROM account_news_told`;
    await db.sql`DELETE FROM account_news`;
    await db.sql`
      UPDATE users SET deleted_at = ${at(-1)}, email = NULL, email_normalized = NULL
      WHERE id <> ${founderId} AND deleted_at IS NULL
    `;
    await db.sql`UPDATE creators SET status = 'closed' WHERE user_id <> ${founderId}`;
    await db.sql`UPDATE users SET created_at = ${at(-300)}`;
  });

  const person = async (name: string, since = at(-10)) => {
    const email = `${name}_${n}@example.test`;
    const [row] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized, created_at) VALUES (${email}, ${email}, ${since})
      RETURNING id
    `;
    return { userId: row?.id ?? '', email };
  };
  const player = async (name: string, game = 'horror', status: 'paid' | 'refunded' = 'paid') => {
    const who = await person(name);
    await seedOrder(db.sql, { buyer: { userId: who.userId }, game, status, at: at(-9) });
    return who;
  };
  const words = {
    subject: 'Our Privacy Policy changes',
    body: 'What’s new: a company.\n\nWhy: it helps.',
  };
  const policy = (minor = 1): NewsSubject => ({ about: 'privacy', version: `${n}.${minor}.0` });
  const announce = (
    news: NewsSubject = policy(),
    over: { startsOn?: string; words?: typeof words | null; now?: Date } = {},
  ) => {
    const { now = NOW, ...more } = over;
    const by = { founderId, reason: 'The lawyer approved it', now };
    return announceNews(app, { ...news, startsOn: day(32), words, ...more }, by);
  };
  const tell = (now = NOW, limit = 100) =>
    tellAboutNews(app, queue, { limit, requestId: 'req_news', now });
  const emails = () => db.sql<{ recipient: string; kind: string; template: string }[]>`
    SELECT recipient, kind, template_id AS template FROM messages WHERE news_id IS NOT NULL
    ORDER BY recipient
  `;
  const refused = (code: AccountNewsError['code']) =>
    expect.objectContaining({ name: 'AccountNewsError', code });

  it('tells everybody with an account of a new Privacy Policy, once, in the words approved', async () => {
    const maya = await player('maya');
    const jon = await person('jon');
    const { creatorId } = await seedCreator(db.sql, `leo_${n}`);
    // Whoever signs up after the announcement finds the new text on the site.
    await person('late', at(1));
    const gone = await person('gone');
    await db.sql`UPDATE users SET deleted_at = ${NOW} WHERE id = ${gone.userId}`;

    // The founder, who streams too, is one of them.
    expect(await newsAudience(app, policy(), NOW)).toBe(4);
    expect(await announce()).toBe(4);
    // Nothing goes out with the decision itself.
    expect(await emails()).toEqual([]);
    expect(await accountNews(app, 'privacy')).toEqual([
      {
        ...{ id: expect.any(String) as string, version: `${n}.1.0`, game: null, smallFix: false },
        ...{ ...words, startsOn: day(32), announcedAt: NOW, announcedBy: 'ada@example.com' },
        ...{ told: 0, left: 4 },
      },
    ]);
    expect([await tell(at(0), 3), await tell(at(0), 3), await tell(at(0), 3)]).toEqual([3, 1, 0]);

    expect(await emails()).toEqual(
      [jon, maya].map(({ email }) => ({
        ...{ recipient: email, kind: 'service', template: NEWS_TEMPLATE_ID },
      })),
    );
    // A creator has it on the dashboard, and gets the email of a notice.
    expect(await creatorNotices(app, creatorId, NOW)).toMatchObject([{ kind: 'terms', ...words }]);
    // Codes and receipts go first.
    expect(sent.every(({ priority }) => priority === 0)).toBe(true);
    const [news] = await accountNews(app, 'privacy');
    expect(news).toMatchObject({ told: 4, left: 0 });
    expect(await newsMail(app, news?.id ?? '')).toEqual(words);
    const [row] = await db.sql`
      SELECT action, reason, after FROM audit_log WHERE entity = ${`privacy_policy:${n}.1.0`}
    `;
    expect(row).toEqual({
      ...{ action: 'privacy.announce', reason: 'The lawyer approved it' },
      after: { startsOn: day(32), people: 4 },
    });
  });

  it('tells of a game that moves only whoever has it', async () => {
    const maya = await player('maya', 'horror');
    await player('jon', 'cozy');
    await player('back', 'horror', 'refunded');
    const moves: NewsSubject = { about: 'transfer', game: 'horror' };
    expect(await announce(moves)).toBe(1);
    expect(await tell()).toBe(1);
    expect(await emails()).toMatchObject([{ recipient: maya.email }]);
    expect(await accountNews(app, 'transfer')).toMatchObject([
      { game: 'Horror game', version: null, told: 1, left: 0 },
    ]);
    expect(await accountNews(app, 'privacy')).toEqual([]);
    await expect(announce(moves)).rejects.toEqual(refused('announced'));
    // The day has moved: that is news of its own.
    expect(await announce(moves, { startsOn: day(60) })).toBe(1);
    await expect(announce({ about: 'transfer', game: 'chess' })).rejects.toEqual(
      refused('unknown_game'),
    );
    await expect(announce({ about: 'transfer', game: 'szr' })).rejects.toEqual(refused('nobody'));
  });

  it('tells also whoever opens an account and buys a game that is about to move', async () => {
    const maya = await player('maya', 'horror');
    const moves: NewsSubject = { about: 'transfer', game: 'horror' };
    expect(await announce(moves)).toBe(1);
    expect(await tell()).toBe(1);
    const buys = async (name: string, when: Date) => {
      const who = await person(name, when);
      await seedOrder(db.sql, { buyer: { userId: who.userId }, game: 'horror', at: when });
      return who;
    };
    const leo = await buys('leo', at(9));
    expect(await accountNews(app, 'transfer')).toMatchObject([{ told: 1, left: 1 }]);
    expect(await tell(at(9))).toBe(1);
    expect((await emails()).map(({ recipient }) => recipient)).toEqual([leo.email, maya.email]);
    // It starts on day 32. Whoever buys after that has nothing that moves.
    await buys('eva', at(33));
    expect(await tell(at(33))).toBe(0);
    expect(await accountNews(app, 'transfer')).toMatchObject([{ told: 2, left: 0 }]);
  });

  it('is told at least 30 whole days ahead, which the database holds to as well', async () => {
    await expect(announce(policy(), { startsOn: day(30) })).rejects.toEqual(refused('too_soon'));
    await expect(app`
      INSERT INTO account_news (about, version, starts_on, subject, body, announced_by, announced_at)
      VALUES ('privacy', 'x', ${day(30)}, 'S', 'B', ${founderId}, ${NOW})
    `).rejects.toThrow('account_news_in_time');
    expect(await accountNews(app, 'privacy')).toEqual([]);
  });

  it('writes a small fix down, on any day, and tells nobody', async () => {
    expect(await announce(policy(), { startsOn: day(0), words: null })).toBe(0);
    expect(await tell()).toBe(0);
    expect(await accountNews(app, 'privacy')).toMatchObject([
      { smallFix: true, subject: null, body: null, told: 0, left: 0 },
    ]);
    await expect(announce()).rejects.toEqual(refused('announced'));
    const [row] = await db.sql`
      SELECT action FROM audit_log WHERE entity = ${`privacy_policy:${n}.1.0`}
    `;
    expect(row).toEqual({ action: 'privacy.small_fix' });
  });

  it('is announced once by two founders at once, and told once by two workers', async () => {
    const maya = await person('maya');
    const hold = (tx: postgres.TransactionSql) => tx`LOCK TABLE account_news IN EXCLUSIVE MODE`;
    const caught = (promise: Promise<number>) => promise.catch((error: unknown) => error);
    const both = await atOnce(db.sql, hold, [() => caught(announce()), () => caught(announce())]);
    expect(both).toEqual(expect.arrayContaining([2, refused('announced')]));
    const told = await atOnce(
      db.sql,
      (tx) => tx`SELECT FROM users WHERE id IN (${maya.userId}, ${founderId}) FOR UPDATE`,
      [() => tell(), () => tell()],
    );
    expect(told.reduce((sum, heard) => sum + heard, 0)).toBe(2);
    expect(await emails()).toHaveLength(1);
  });

  it('goes on after somebody who cannot be told, and tries them again', async () => {
    stuck = (await person('a_first')).email;
    const { email } = await person('b_second');
    await announce();
    await expect(tell()).rejects.toThrow('1 of 3 people were not told of what was announced');
    expect(await emails()).toMatchObject([{ recipient: email }]);
    stuck = '';
    expect(await tell()).toBe(1);
    // Long after it started, whoever signs in reads it on the site.
    await person('c_third');
    expect(await tell(at(50))).toBe(0);
  });

  it('stands in their history, and goes with their account', async () => {
    const { userId } = await person('maya');
    await announce();
    await tell();
    const who = await personOf(app, userId);
    if (!who) throw new Error('nobody');
    const keys = { keyring: new Map() } as never;
    const history = await personHistory(app, keys, who, { before: null, limit: 5 });
    expect(history).toMatchObject([
      { what: 'email', templateId: NEWS_TEMPLATE_ID, words: { subject: words.subject } },
    ]);
    await closeAccount(app, { userId, scope: 'account', now: at(1) });
    expect(await emails()).toEqual([]);
    expect(await accountNews(app, 'privacy')).toMatchObject([{ told: 1, left: 0 }]);
  });

  it('goes with an account that was emptied in any other way, as the next day’s job finds it', async () => {
    const { userId } = await person('review');
    await announce();
    await tell();
    // As `forgetReviewAccounts` leaves it.
    await db.sql`
      UPDATE users SET deleted_at = ${at(40)}, email = NULL, email_normalized = NULL
      WHERE id = ${userId}
    `;
    expect(await emails()).toHaveLength(1);
    await emptyDeletedAccounts(app, { before: at(41), limit: 100 });
    expect(await emails()).toEqual([]);
    // It comes up once, and not every day again.
    expect(await emptyDeletedAccounts(app, { before: at(41), limit: 100 })).toBe(0);
  });

  it('sends nothing to another address than the account’s, and changes nothing that was said', async () => {
    const { userId } = await person('maya');
    await announce();
    await tell();
    const [news] = await accountNews(app, 'privacy');
    await expect(app`
      UPDATE messages SET recipient = 'other@example.test'
      WHERE news_id = ${news?.id ?? ''} AND news_user_id = ${userId}
    `).rejects.toThrow();
    for (const write of [
      app`UPDATE account_news SET body = 'x'`,
      app`DELETE FROM account_news`,
      app`DELETE FROM account_news_told`,
    ]) {
      await expect(write).rejects.toThrow('permission denied');
    }
  });
});
