import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { TransactionalQueue } from './messages';
import { creatorNotices, tellCreator } from './notices';
import { agreeToTerms } from './terms';
import {
  announceTerms,
  tellAboutTerms,
  termsAnnouncements,
  termsAudience,
  type NewTerms,
} from './terms-announcements';
import { atOnce, seedCreator, useMigratedDatabase } from './test-helpers';

/** New Creator Terms (29.2, 29.3, 29.5), announced by a founder and told by the worker, as the app. */
describe('announcing new Creator Terms', () => {
  const db = useMigratedDatabase();
  const NOW = new Date('2027-01-10T15:00:00Z');
  const day = (days: number) =>
    new Date(NOW.getTime() + days * 86_400_000).toISOString().slice(0, 10);
  const minutes = (count: number) => new Date(NOW.getTime() + count * 60_000);
  let app: postgres.Sql;
  let founderId = '';
  let n = 0;
  /** Creators whose email cannot be queued. */
  let stuck: string[] = [];
  const queue: TransactionalQueue = {
    send: async (_name, { payload }, tx) => {
      const { messageId } = payload as { messageId: string };
      const [row] = await tx`SELECT creator_id AS id FROM messages WHERE id = ${messageId}`;
      if (stuck.includes(String(row?.id))) throw new Error('the queue is down');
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
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });
  beforeEach(async () => {
    n += 1;
    stuck = [];
    // Each test starts with creators and versions of its own.
    await db.sql`DELETE FROM terms_announcements`;
    await db.sql`UPDATE creators SET status = 'closed'`;
  });

  /** Somebody who pressed "I agree" to these versions, the last of them on `at`. */
  const creator = async (name: string, versions: readonly string[], at = minutes(-60)) => {
    const { userId, creatorId } = await seedCreator(db.sql, `${name}_${n}`);
    await db.sql`DELETE FROM terms_acceptances WHERE user_id = ${userId}`;
    for (const version of versions) {
      await agreeToTerms(app, { userId, document: 'creator', version, now: at });
    }
    return creatorId;
  };
  const version = (minor = 1) => `${n}.${minor}.0`;
  const words = (over: Partial<NewTerms> = {}): NewTerms => ({
    ...{ version: version(), startsOn: day(32), rule: 'usual' },
    ...{ subject: 'Our Creator Terms change', body: 'What’s new: a clause.\n\nWhy: it helps.' },
    ...over,
  });
  const announce = (over: Partial<NewTerms> = {}, now = NOW) =>
    announceTerms(app, words(over), { founderId, reason: 'The lawyer approved it', now });
  const tell = (now = NOW, limit = 100) =>
    tellAboutTerms(app, queue, { limit, requestId: 'req_terms', now });
  const about = (creatorId: string) => creatorNotices(app, creatorId, NOW);

  it('tells everybody who agreed to an earlier version, once, in the words approved', async () => {
    const early = await creator('early', ['0.9']);
    const eager = await creator('eager', ['0.9', version()]);
    const held = await creator('held', ['0.9']);
    await db.sql`UPDATE creators SET status = 'suspended' WHERE id = ${held}`;
    // Nobody has to tell these: no version is theirs, they are gone, or they start with this one.
    const others = [
      await creator('never', []),
      await creator('gone', ['0.9']),
      await creator('new', [version()]),
      await creator('later', ['0.9'], minutes(1)),
    ];
    await db.sql`UPDATE creators SET status = 'closed' WHERE id = ${others[1] ?? ''}`;
    await db.sql`
      INSERT INTO terms_acceptances (user_id, document, version, accepted_at)
      SELECT user_id, 'buyer', '0.9', ${minutes(-60)} FROM creators WHERE id = ${others[0] ?? ''}
    `;

    expect(await termsAudience(app, version(), NOW)).toBe(3);
    expect(await announce()).toBe(3);
    // Nothing goes out with the decision itself.
    expect(await about(early)).toEqual([]);
    expect((await termsAnnouncements(app))[0]).toEqual({
      ...{ ...words(), announcedAt: NOW, announcedBy: 'ada@example.com', told: 0, left: 3 },
    });

    expect(await tell(minutes(1), 2)).toBe(2);
    expect(await tell(minutes(2), 2)).toBe(1);
    expect(await tell(minutes(3), 2)).toBe(0);
    for (const id of [early, eager, held]) {
      const { subject, body } = words();
      expect(await about(id)).toMatchObject([{ kind: 'terms', subject, body }]);
    }
    for (const id of others) expect(await about(id)).toEqual([]);
    expect((await termsAnnouncements(app))[0]).toMatchObject({ told: 3, left: 0 });
    const sent = await db.sql`
      SELECT recipient, kind, template_id FROM messages WHERE creator_id = ${early}
    `;
    expect(sent).toEqual([
      { recipient: `early_${n}@example.com`, kind: 'service', template_id: 'account.notice' },
    ]);
  });

  it('is announced once, with who did it and why, by one of two founders at once', async () => {
    await creator('maya', ['0.9']);
    const outcomes = await atOnce(
      db.sql,
      async (tx) => {
        await tx`SET LOCAL ROLE sp_app`;
        await tx`
          INSERT INTO terms_announcements
            VALUES (${version()}, ${day(40)}, 'usual', 'S', 'B', ${founderId}, ${NOW})
        `;
      },
      [() => announce()],
    ).catch((error: unknown) => error);
    expect(outcomes).toMatchObject({ code: 'announced' });
    await expect(announce()).rejects.toMatchObject({ code: 'announced' });

    expect(await announce({ version: version(2) })).toBe(1);
    const log = await db.sql`
      SELECT actor, action, entity, before, after, reason, at FROM audit_log
      WHERE entity LIKE ${`creator_terms:${n}.%`}
    `;
    expect(log).toEqual([
      {
        ...{ actor: `founder:${founderId}`, action: 'terms.announce' },
        ...{ entity: `creator_terms:${version(2)}`, before: null },
        after: { startsOn: day(32), rule: 'usual', creators: 1 },
        ...{ reason: 'The lawyer approved it', at: NOW },
      },
    ]);
  });

  it('gives everybody the notice that the terms promise, by the rule it goes by', async () => {
    const maya = await creator('maya', ['0.9']);
    for (const [rule, first] of [
      ['usual', 32],
      ['lower_rate', 92],
      ['better_for_you', 0],
      ['law', 0],
    ] as const) {
      const next = version(first + (rule === 'law' ? 200 : 1));
      await expect(
        announce({ version: next, rule, startsOn: day(first - 1) }),
        rule,
      ).rejects.toMatchObject({ code: 'too_soon' });
      await expect(announce({ version: next, rule, startsOn: day(first) }), rule).resolves.toBe(1);
    }
    expect(await tell()).toBe(4);
    expect(await about(maya)).toHaveLength(4);

    // And the database, whatever the app asks for.
    const store = (rule: string, startsOn: string) => app`
      INSERT INTO terms_announcements
      VALUES (${`${n}.9.${rule}`}, ${startsOn}, ${rule}, 'S', 'B', ${founderId}, ${NOW})
    `;
    for (const [rule, days] of [
      ['usual', 30],
      ['lower_rate', 90],
      ['law', -1],
      ['soon', 400],
    ] as const) {
      await expect(store(rule, day(days)), rule).rejects.toThrow('violates check constraint');
    }
    await expect(store('usual', day(31))).resolves.toMatchObject({ count: 1 });
  });

  it('is not announced to nobody', async () => {
    await creator('new', [version()]);
    await expect(announce()).rejects.toMatchObject({ code: 'nobody' });
    expect(await termsAnnouncements(app)).toEqual([]);
  });

  it('reaches the others when one cannot be told, who is told the next time', async () => {
    const [unlucky, lucky] = [await creator('one', ['0.9']), await creator('two', ['0.9'])];
    await announce();
    stuck = [unlucky];
    await expect(tell()).rejects.toThrow('1 of 2 creators were not told of new terms');
    expect(await about(lucky)).toHaveLength(1);
    expect(await about(unlucky)).toHaveLength(0);
    expect((await termsAnnouncements(app))[0]).toMatchObject({ told: 1, left: 1 });
    stuck = [];
    expect(await tell(minutes(1))).toBe(1);
  });

  it('tells nobody twice when two runs meet, and counts them once', async () => {
    const maya = await creator('maya', ['0.9']);
    await announce();
    const { subject, body } = words();
    const outcomes = await atOnce(
      db.sql,
      async (tx) => {
        await tx`SET LOCAL ROLE sp_app`;
        await tellCreator(tx, queue, {
          ...{ creatorId: maya, notice: { kind: 'terms', subject, body } },
          ...{ key: `terms:${version()}`, requestId: 'req_other', now: NOW },
        });
      },
      [() => tell()],
    );
    expect(outcomes).toEqual([0]);
    expect(await about(maya)).toHaveLength(1);
  });

  it('is not told to somebody who closes their account at that moment', async () => {
    const maya = await creator('maya', ['0.9']);
    await announce();
    const outcomes = await atOnce(
      db.sql,
      (tx) => tx`UPDATE creators SET status = 'closed' WHERE id = ${maya}`,
      [() => tell()],
    );
    expect(outcomes).toEqual([0]);
    expect(await about(maya)).toEqual([]);
  });

  it('is told until a week after it started, and to nobody who comes back later', async () => {
    const maya = await creator('maya', ['0.9']);
    await announce({ rule: 'law', startsOn: day(0) });
    await db.sql`UPDATE creators SET status = 'closed' WHERE id = ${maya}`;
    expect(await tell()).toBe(0);
    await db.sql`UPDATE creators SET status = 'active' WHERE id = ${maya}`;
    expect(await tell(minutes(8 * 1440))).toBe(0);
    expect(await tell(minutes(7 * 1440))).toBe(1);
  });

  it('does not name a founder whose account is deleted', async () => {
    await creator('maya', ['0.9']);
    const { userId } = await seedCreator(db.sql, `former_${n}`);
    await announceTerms(app, words(), { founderId: userId, reason: 'Approved', now: NOW });
    const by = async () => (await termsAnnouncements(app)).map(({ announcedBy }) => announcedBy);
    expect(await by()).toEqual([`former_${n}@example.com`]);
    await db.sql`UPDATE users SET deleted_at = now() WHERE id = ${userId}`;
    expect(await by()).toEqual([null]);
  });

  it('is a record that the app cannot change or take back', async () => {
    await creator('maya', ['0.9']);
    await announce();
    for (const change of [
      app`UPDATE terms_announcements SET body = 'Something else'`,
      app`UPDATE terms_announcements SET starts_on = ${day(300)}`,
      app`DELETE FROM terms_announcements`,
    ]) {
      await expect(change).rejects.toThrow('permission denied');
    }
  });
});
