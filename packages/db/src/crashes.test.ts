import { randomUUID } from 'node:crypto';

import { DATABASE_HOOK_TIMEOUT_MS } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  dropCrashReports,
  dropForgottenLog,
  forgottenLogs,
  reportCrash,
  type CrashLogStore,
  type CrashReport,
  type CrashReportResult,
} from './crashes';
import { atOnce, useMigratedDatabase } from './test-helpers';

const NOW = new Date('2027-03-20T12:00:00.700Z');
const days = (n: number) => new Date(NOW.getTime() + n * 86_400_000);

const crash = (change: Partial<CrashReport> = {}): CrashReport => ({
  crashId: randomUUID(),
  game: 'horror',
  installId: randomUUID(),
  version: '1.3.0',
  platform: 'windows',
  signatureHash: '5c'.repeat(32),
  occurredAt: days(-1),
  log: { contentLength: 48_213, contentType: 'text/plain' },
  ...change,
});

describe('crash reports (plan 8.2, 8.6)', () => {
  const db = useMigratedDatabase();
  /** The api: the application role. */
  let sql: postgres.Sql;
  beforeAll(() => {
    sql = postgres(db.url, {
      prepare: false,
      max: 5,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(() => sql.end());

  /** What the bucket was asked to sign. */
  const signed: Parameters<CrashLogStore['presignPut']>[] = [];
  const logs: CrashLogStore = {
    presignPut: async (...asked) => {
      signed.push(asked);
      return { url: `https://bucket.test/${asked[0]}?${signed.length}`, headers: { a: 'b' } };
    },
  };
  const report = (one: CrashReport, now = NOW, store: CrashLogStore | null = logs) =>
    sql.begin((tx) => reportCrash(tx, store, one, now));
  const row = async ({ crashId }: CrashReport) => {
    const [kept] = await db.sql`
      SELECT g.slug AS game, r.install_id, r.version, r.platform, r.signature_hash,
             r.log_object_key, r.occurred_at, r.created_at
      FROM crash_reports r JOIN games g ON g.id = r.game_id WHERE r.id = ${crashId}
    `;
    return kept;
  };
  const place = (result: CrashReportResult) =>
    result.status === 'reported' ? (result.upload?.url ?? null) : result.status;

  it('keeps the report, and says where its log goes and until when', async () => {
    const one = crash();
    signed.length = 0;
    const key = `horror/${one.crashId}.log`;
    expect(await report(one)).toEqual({
      status: 'reported',
      upload: {
        url: `https://bucket.test/${key}?1`,
        headers: { a: 'b' },
        expiresAt: new Date('2027-03-20T12:15:00Z'),
      },
    });
    const from = new Date('2027-03-20T12:00:00Z');
    expect(signed).toEqual([[key, { from, expiresInSeconds: 900, ...one.log }]]);
    expect(await row(one)).toEqual({
      game: 'horror',
      install_id: one.installId,
      version: '1.3.0',
      platform: 'windows',
      signature_hash: one.signatureHash,
      log_object_key: key,
      occurred_at: days(-1),
      created_at: NOW,
    });
    const packed = crash({ log: { contentLength: 9, contentType: 'application/gzip' } });
    await report(packed);
    expect((await row(packed))?.log_object_key).toBe(`horror/${packed.crashId}.log.gz`);
  });

  it('takes a report without a log, and one from a clock that is wrong', async () => {
    const bare = crash({ log: null, occurredAt: new Date('9999-12-31T00:00:00Z') });
    signed.length = 0;
    expect(await report(bare)).toEqual({ status: 'reported', upload: null });
    expect(signed).toEqual([]);
    expect(await row(bare)).toMatchObject({ log_object_key: null, occurred_at: NOW });
    // It does not need the bucket either. One that does fails whole, and the game tries again.
    expect(place(await report(crash({ log: null }), NOW, null))).toBeNull();
    const waiting = crash();
    await expect(report(waiting, NOW, null)).rejects.toThrow('CRASH_LOGS_ACCESS_KEY_ID is not set');
    expect(await row(waiting)).toBeUndefined();
    expect(await report(crash({ game: 'no-such-game' }))).toEqual({ status: 'no_game' });
  });

  it('counts a crash once, and gives another URL for its log while a game may still have it', async () => {
    const one = crash();
    await report(one);
    const again = { ...one, version: '9.9.9', log: { ...crash().log, contentLength: 7 } };
    signed.length = 0;
    expect(place(await report(again as CrashReport, days(29)))).toMatch(`${one.crashId}.log`);
    // For what the game has now. The first report stands.
    expect(signed[0]?.[1]).toMatchObject({ contentLength: 7 });
    expect(await row(one)).toMatchObject({ version: '1.3.0', created_at: NOW });
    expect(place(await report(one, days(30)))).toBeNull();
  });

  it('never lets anybody send a log for a crash that is not theirs', async () => {
    const one = crash();
    await report(one);
    signed.length = 0;
    for (const other of [{ installId: randomUUID() }, { game: 'cozy' }]) {
      expect(place(await report({ ...one, ...other }))).toBeNull();
    }
    expect(signed).toEqual([]);
    expect(await row(one)).toMatchObject({ game: 'horror', install_id: one.installId });
  });

  it('keeps one report when the same crash is reported twice at the same moment', async () => {
    const one = crash();
    const lock = (tx: postgres.TransactionSql) => tx`LOCK TABLE crash_reports IN SHARE MODE`;
    const places = await atOnce(db.sql, lock, [() => report(one), () => report(one)]);
    for (const answer of places) expect(place(answer)).toMatch(`${one.crashId}.log`);
    expect(await row(one)).toBeDefined();
  });

  it('deletes the oldest first, and never more than asked', async () => {
    await db.sql`TRUNCATE crash_reports`;
    const old = [-95, -93, -91, -89].map((n) => ({ one: crash(), at: days(n) }));
    for (const { one, at } of old) await report(one, at);
    expect(await dropCrashReports(sql, { before: days(-90), limit: 2 })).toBe(2);
    const left = async () =>
      (await db.sql`SELECT id FROM crash_reports ORDER BY created_at`).map(
        ({ id }) => id as string,
      );
    expect(await left()).toEqual(old.slice(2).map(({ one }) => one.crashId));
    expect(await dropCrashReports(sql, { before: days(-90), limit: 2 })).toBe(1);
    expect(await dropCrashReports(sql, { before: days(-90), limit: 2 })).toBe(0);
    expect(await left()).toEqual([old[3]?.one.crashId]);
  });

  it('knows which logs are left to delete, once no link to them works any more', async () => {
    await db.sql`
      INSERT INTO forgotten_crash_logs (object_key, forgotten_at) VALUES
        ('horror/late.log', ${new Date(NOW.getTime() - 59 * 60_000)}), ('horror/b.log', ${days(-1)}),
        ('horror/a.log', ${days(-1)}), ('horror/first.log.gz', ${days(-2)})
    `;
    expect(await forgottenLogs(sql, { now: NOW, limit: 2 })).toEqual([
      ...['horror/first.log.gz', 'horror/a.log'],
    ]);
    await dropForgottenLog(sql, 'horror/first.log.gz');
    expect(await forgottenLogs(sql, { now: NOW })).toEqual(['horror/a.log', 'horror/b.log']);
    // Only the function that forgets an account writes any down.
    await expect(
      sql`INSERT INTO forgotten_crash_logs (object_key) VALUES ('horror/x.log')`,
    ).rejects.toThrow('permission denied');
  });
});
