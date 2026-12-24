import { randomBytes } from 'node:crypto';

import { Keyring } from '@sp/domain';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  answerOnce,
  IdempotencyInProgressError,
  IdempotencyKeyReusedError,
  pruneIdempotency,
  type NamedRequest,
  type Outcome,
} from './idempotency';
import { asApp, useMigratedDatabase } from './test-helpers';

const db = useMigratedDatabase();
const sealing = new Keyring(new Map([[1, randomBytes(32)]]));

/** The api's pool: the application role, several connections. */
let app: postgres.Sql;
beforeAll(() => {
  app = postgres(db.url, {
    prepare: false,
    max: 6,
    connection: { options: '-c role=sp_app' },
    onnotice: () => undefined,
  });
});
afterAll(() => app.end());

const hash = (digit: string) => digit.repeat(64);
const named = (key: string, requestHash = hash('a'), scope = 'test:one'): NamedRequest => ({
  scope,
  key,
  requestHash,
});

/** Work that adds one row to a table of the app's, and answers with its own number. */
let runs = 0;
const bucket = (name: string) => `idempotency_test.${name.replace('-', '_')}`;
const add =
  (name: string, delayMs = 0) =>
  async (tx: postgres.TransactionSql): Promise<Outcome<string>> => {
    runs += 1;
    const run = runs;
    await tx`
      INSERT INTO rate_limit_hits (bucket, window_start, count)
      VALUES (${`${bucket(name)}:ip:${String(run).padStart(64, '0')}`}, now(), 1)
    `;
    if (delayMs) await tx`SELECT pg_sleep(${delayMs / 1000})`;
    return { answer: { statusCode: 200, body: Buffer.from(`{"run":${run}}`) } };
  };
const added = async (name: string): Promise<number> => {
  const rows = await db.sql`
    SELECT 1 FROM rate_limit_hits WHERE bucket LIKE ${`${bucket(name)}:%`}
  `;
  return rows.length;
};
const text = (outcome: Outcome<string>): string =>
  'answer' in outcome ? outcome.answer.body.toString() : `refused: ${outcome.refusal}`;

describe('answerOnce (plan 8.1, 4.2)', () => {
  it('answers a repeat with the first answer, and does nothing twice', async () => {
    const first = await answerOnce(app, named('repeat'), { sealing }, add('repeat'));
    const second = await answerOnce(app, named('repeat'), { sealing }, add('repeat'));
    expect(text(second)).toBe(text(first));
    expect(second).toMatchObject({ repeated: true, answer: { statusCode: 200 } });
    expect(await added('repeat')).toBe(1);

    // Another scope or another key is another request.
    await answerOnce(app, named('repeat', hash('a'), 'test:two'), { sealing }, add('repeat'));
    await answerOnce(app, named('repeat-2'), { sealing }, add('repeat'));
    expect(await added('repeat')).toBe(3);
  });

  it('runs once when many repeats arrive at the same time', async () => {
    const outcomes = await Promise.all(
      Array.from({ length: 6 }, () =>
        answerOnce(app, named('together'), { sealing }, add('together', 100)),
      ),
    );
    expect(new Set(outcomes.map(text)).size).toBe(1);
    expect(await added('together')).toBe(1);
  });

  it('refuses the key for a different request, and keeps the first answer', async () => {
    const first = await answerOnce(app, named('reused'), { sealing }, add('reused'));
    await expect(
      answerOnce(app, named('reused', hash('b')), { sealing }, add('reused')),
    ).rejects.toBeInstanceOf(IdempotencyKeyReusedError);
    expect(await added('reused')).toBe(1);
    expect(text(await answerOnce(app, named('reused'), { sealing }, add('reused')))).toBe(
      text(first),
    );
  });

  it('leaves nothing when the work fails, so the same key can try again', async () => {
    await expect(
      answerOnce(app, named('fails'), { sealing }, async (tx) => {
        await add('fails')(tx);
        throw new Error('halfway');
      }),
    ).rejects.toThrow('halfway');
    expect(await added('fails')).toBe(0);
    await answerOnce(app, named('fails'), { sealing }, add('fails'));
    expect(await added('fails')).toBe(1);
  });

  it('keeps what a refusal wrote, but not the refusal', async () => {
    const refuse = async (tx: postgres.TransactionSql): Promise<Outcome<string>> => {
      await add('refused')(tx);
      return { refusal: 'too soon' };
    };
    expect(text(await answerOnce(app, named('refused'), { sealing }, refuse))).toBe(
      'refused: too soon',
    );
    expect(await added('refused')).toBe(1);
    expect(
      await db.sql`SELECT 1 FROM api_idempotency WHERE key = 'refused' AND scope = 'test:one'`,
    ).toHaveLength(0);
    // The same key then takes its answer, and keeps that one.
    const answered = await answerOnce(app, named('refused'), { sealing }, add('refused'));
    expect(text(await answerOnce(app, named('refused'), { sealing }, refuse))).toBe(text(answered));
  });

  it('gives up waiting for a first request that takes too long', async () => {
    const slow = answerOnce(app, named('slow'), { sealing }, add('slow', 1500));
    await new Promise((resolve) => setTimeout(resolve, 200));
    await expect(
      answerOnce(app, named('slow'), { sealing, waitMs: 100 }, add('slow')),
    ).rejects.toBeInstanceOf(IdempotencyInProgressError);
    // The first is unharmed, and its answer is there for the next repeat.
    expect(text(await answerOnce(app, named('slow'), { sealing }, add('slow')))).toBe(
      text(await slow),
    );
    expect(await added('slow')).toBe(1);
  });

  it('runs every time without a key', async () => {
    await answerOnce(app, null, { sealing }, add('nameless'));
    await answerOnce(app, null, { sealing }, add('nameless'));
    expect(await added('nameless')).toBe(2);
  });

  it('keeps an answer only sealed, and only in its own row', async () => {
    const secret = 'spr_a-refresh-token-nobody-may-read';
    const answer = async (): Promise<Outcome<string>> => ({
      answer: { statusCode: 200, body: Buffer.from(JSON.stringify({ refresh_token: secret })) },
    });
    await answerOnce(app, named('sealed'), { sealing }, answer);
    const [row] = await db.sql<{ whole: string; response_sealed: Buffer }[]>`
      SELECT i::text AS whole, response_sealed FROM api_idempotency i WHERE key = 'sealed'
    `;
    expect(row?.whole).toContain('sealed');
    expect(row?.whole).not.toContain('refresh');
    expect(row?.response_sealed.toString('latin1')).not.toContain('refresh');
    expect(row?.whole).not.toContain(Buffer.from(secret).toString('hex'));

    // Copied to another key, it does not open: its own scope and key are bound into it.
    await db.sql`
      INSERT INTO api_idempotency (scope, key, request_hash, status_code, response_sealed, key_version)
      SELECT scope, 'moved', request_hash, status_code, response_sealed, key_version
      FROM api_idempotency WHERE key = 'sealed'
    `;
    await expect(answerOnce(app, named('moved'), { sealing }, answer)).rejects.toThrow();
    // Nor under a keyring without its key.
    const other = new Keyring(new Map([[2, randomBytes(32)]]));
    await expect(answerOnce(app, named('sealed'), { sealing: other }, answer)).rejects.toThrow();
  });
});

describe('api_idempotency (migration 0040)', () => {
  it('records an answer once, whole and successful, and never changes the request', async () => {
    await answerOnce(app, named('fixed'), { sealing }, add('fixed'));
    const change = (set: string) =>
      asApp(db.sql, (tx) => tx.unsafe(`UPDATE api_idempotency SET ${set} WHERE key = 'fixed'`));
    await expect(change('status_code = 201')).rejects.toThrow(/recorded once/);
    await expect(change(`request_hash = '${hash('c')}'`)).rejects.toThrow(/permission denied/);
    await expect(change("scope = 'other'")).rejects.toThrow(/permission denied/);

    const insert = (columns: string, values: string) =>
      db.sql.unsafe(
        `INSERT INTO api_idempotency (scope, key, request_hash, ${columns}) VALUES ('s', 'k', 'h', ${values})`,
      );
    await expect(insert('status_code', '200')).rejects.toThrow(/answer_whole/);
    await expect(
      insert(
        'status_code, response_sealed, key_version',
        "400, decode(repeat('00', 40), 'hex'), 1",
      ),
    ).rejects.toThrow(/success/);
    await expect(
      insert('status_code, response_sealed, key_version', "200, 'clear text', 1"),
    ).rejects.toThrow(/response_sealed/);
  });

  it('forgets answers after a day', async () => {
    await answerOnce(app, named('old'), { sealing }, add('old'));
    const later = (hours: number) => new Date(Date.now() + hours * 3_600_000);
    await pruneIdempotency(app, later(23.9));
    expect(await db.sql`SELECT 1 FROM api_idempotency WHERE key = 'old'`).toHaveLength(1);
    expect(await pruneIdempotency(app, later(24.1))).toBeGreaterThan(0);
    expect(await db.sql`SELECT 1 FROM api_idempotency`).toHaveLength(0);
  });
});
