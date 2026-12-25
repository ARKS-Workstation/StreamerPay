import { randomUUID } from 'node:crypto';

import {
  agreeToTerms,
  announceNews,
  announceTerms,
  issueConsoleInvite,
  MESSAGE_SEND_JOB,
  migrate,
  NEWS_AT_ONCE,
  termsAnnouncements,
  TERMS_NOTICES_AT_ONCE,
} from '@sp/db';
import { createLogger } from '@sp/domain';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { JobContext } from './jobs';
import { termsNoticesJob } from './terms';

/** Telling creators about new Creator Terms (29.2; plan 14.2 Messages), as the app's role. */
describe('the job that tells creators about new terms', () => {
  const db = useTestDatabase();
  const NOW = new Date('2027-01-10T15:00:00Z');
  let app: postgres.Sql;
  let founderId = '';

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      max: 3,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    ({ userId: founderId } = await issueConsoleInvite(db.sql, {
      email: 'ada@example.test',
      now: NOW,
    }));
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });

  it('tells a minute’s worth at a time, once each, and logs how many and not whom', async () => {
    const users = await db.sql<{ id: string }[]>`
      WITH people AS (
        INSERT INTO users (email, email_normalized)
        SELECT address, address
        FROM (SELECT 'maya' || n || '@example.test' AS address
              FROM generate_series(1, ${TERMS_NOTICES_AT_ONCE + 1}) n) AS made
        RETURNING id, email
      )
      INSERT INTO creators (user_id, handle)
      SELECT id, split_part(email, '@', 1) FROM people RETURNING user_id AS id
    `;
    for (const { id: userId } of users) {
      const early = new Date('2026-11-01T09:00:00Z');
      await agreeToTerms(db.sql, { userId, document: 'creator', version: '1.0', now: early });
    }

    const queued: string[] = [];
    /** Whose email the queue does not take. */
    let refuses = '';
    const queue = {
      send: async (name: string, { payload }: { payload: unknown }, tx: postgres.Sql) => {
        expect(name).toBe(MESSAGE_SEND_JOB);
        const { messageId } = payload as { messageId: string };
        const [message] = await tx<{ recipient: string }[]>`
          SELECT recipient FROM messages WHERE id = ${messageId}
        `;
        if (message?.recipient === refuses) throw new Error('the queue is down');
        queued.push(messageId);
        return randomUUID();
      },
    };
    const lines: string[] = [];
    const log = createLogger({ level: 'info' }, { write: (line: string) => lines.push(line) });
    const job = termsNoticesJob(app, queue as never, () => NOW);
    const run = () =>
      job.handler({} as never, { log, requestId: randomUUID() } as unknown as JobContext);
    const news = async () => {
      const [terms] = await termsAnnouncements(app);
      return { told: terms?.told, left: terms?.left };
    };
    expect(job).toMatchObject({ name: 'terms-notices', cron: '* * * * *' });

    // Nothing to tell yet.
    await run();
    expect(lines).toEqual([]);

    await announceTerms(
      app,
      {
        ...{ version: '1.1', startsOn: '2027-02-15', rule: 'usual' },
        ...{ subject: 'Our Creator Terms change on Feb 15, 2027', body: 'What’s new: a clause.' },
      },
      { founderId, reason: 'The lawyer approved it', now: NOW },
    );
    await run();
    expect(await news()).toEqual({ told: TERMS_NOTICES_AT_ONCE, left: 1 });

    // One who cannot be told is tried again, and the run says that it failed.
    const [last] = await db.sql<{ email: string }[]>`
      SELECT u.email FROM creators c JOIN users u ON u.id = c.user_id
      WHERE NOT EXISTS (SELECT FROM account_notices n WHERE n.creator_id = c.id)
    `;
    refuses = last?.email ?? '';
    await expect(run()).rejects.toThrow('1 of 1 creators were not told of new terms');
    expect(await news()).toEqual({ told: TERMS_NOTICES_AT_ONCE, left: 1 });
    refuses = '';
    await run();
    await run();
    expect(await news()).toEqual({ told: TERMS_NOTICES_AT_ONCE + 1, left: 0 });

    // The same job tells everybody with an account of a new Privacy Policy, the founder too.
    const subject = { about: 'privacy', version: '1.1', startsOn: '2027-02-15' } as const;
    const policy = { subject: 'Our Privacy Policy changes on Feb 15, 2027', body: 'What’s new.' };
    const by = { founderId, reason: 'The lawyer approved it', now: NOW };
    expect(await announceNews(app, { ...subject, words: policy }, by)).toBe(NEWS_AT_ONCE + 2);
    const before = queued.length;
    await run();
    await run();
    await run();
    expect(queued).toHaveLength(before + NEWS_AT_ONCE + 2);
    expect(lines.slice(-2).map((line) => (JSON.parse(line) as { told: number }).told)).toEqual([
      ...[NEWS_AT_ONCE, 2],
    ]);
    queued.length = before;
    lines.length = 2;

    expect(new Set(queued).size).toBe(TERMS_NOTICES_AT_ONCE + 1);
    expect(queued).toHaveLength(TERMS_NOTICES_AT_ONCE + 1);
    const logged = lines.map((line) => JSON.parse(line) as { told?: number; msg?: string });
    expect(logged.map(({ told }) => told)).toEqual([TERMS_NOTICES_AT_ONCE, 1]);
    expect(lines.join()).not.toMatch(/maya|example\.test|What’s new/);
  });
});
