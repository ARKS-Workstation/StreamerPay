import { IDEMPOTENCY_HOURS } from '@sp/config';
import { open, seal, type Keyring } from '@sp/domain';
import type postgres from 'postgres';

/** An answer as it goes out: its status, and the exact bytes of its body. */
export interface Answer {
  statusCode: number;
  body: Buffer;
}

/** A request that names itself, so that repeating it is safe (plan 8.1 `Idempotency-Key`). */
export interface NamedRequest {
  /** The operation and its caller, so one caller's keys never meet another's. */
  scope: string;
  key: string;
  /** SHA-256 of the whole request, in hex. */
  requestHash: string;
}

/**
 * What the work came to. An answer is kept for a repeat. A refusal commits what the work wrote (a
 * poll that came too soon is counted, a stolen token ends its family) but is not kept, so the
 * request can be repeated with the same key. Work that throws leaves nothing at all.
 */
export type Outcome<Refusal> = { answer: Answer; repeated?: true } | { refusal: Refusal };

/** The key was already used for a different request. */
export class IdempotencyKeyReusedError extends Error {
  constructor() {
    super('this idempotency key was used for a different request');
    this.name = 'IdempotencyKeyReusedError';
  }
}

/** The first request with this key has not finished. */
export class IdempotencyInProgressError extends Error {
  constructor() {
    super('the first request with this idempotency key is still running');
    this.name = 'IdempotencyInProgressError';
  }
}

export interface AnswerOnceOptions {
  /** Seals the kept answers: they can hold licence and refresh tokens (plan 8.3). */
  sealing: Keyring;
  /** How long a repeat waits for the first request to finish. */
  waitMs?: number;
}

const WAIT_MS = 2_000;
const LOCK_NOT_AVAILABLE = '55P03';

/** Binds a sealed answer to its row, so it cannot be moved to another request and still open. */
const context = ({ scope, key, requestHash }: NamedRequest) =>
  `idempotency:${JSON.stringify([scope, key, requestHash])}`;

/**
 * Runs `work` in a transaction, once for each scope and key (plan 8.1, 4.2, AT-10). A repeat gets
 * the first answer again, byte for byte, and `work` does not run. Two at the same time are one: the
 * second waits for the first to commit, on the row's own primary key, then reads its answer. The
 * key, the answer and whatever `work` writes commit together or not at all, so a crash halfway
 * leaves nothing that a repeat would miss.
 *
 * `work` must do all its writing through the transaction it is given: a second connection taken
 * from the pool while this one is held could wait for ever.
 */
export async function answerOnce<Refusal>(
  sql: postgres.Sql,
  request: NamedRequest | null,
  { sealing, waitMs = WAIT_MS }: AnswerOnceOptions,
  work: (tx: postgres.TransactionSql) => Promise<Outcome<Refusal>>,
): Promise<Outcome<Refusal>> {
  if (!request) return sql.begin(work) as Promise<Outcome<Refusal>>;
  const { scope, key, requestHash } = request;

  return sql.begin(async (tx) => {
    const claimed = await claim(tx, request, waitMs);
    if (!claimed) {
      const [kept] = await tx<
        {
          request_hash: string;
          status_code: number | null;
          response_sealed: Buffer | null;
          key_version: number | null;
        }[]
      >`
        SELECT request_hash, status_code, response_sealed, key_version
        FROM api_idempotency WHERE scope = ${scope} AND key = ${key}
      `;
      if (kept && kept.request_hash !== requestHash) throw new IdempotencyKeyReusedError();
      // Deleted since the insert met it: the next try starts afresh.
      if (!kept?.status_code || !kept.response_sealed || !kept.key_version) {
        throw new IdempotencyInProgressError();
      }
      const sealed = { ciphertext: kept.response_sealed, keyVersion: kept.key_version };
      return {
        answer: { statusCode: kept.status_code, body: open(sealing, sealed, context(request)) },
        repeated: true,
      };
    }

    const outcome = await work(tx);
    if ('refusal' in outcome) {
      await tx`DELETE FROM api_idempotency WHERE scope = ${scope} AND key = ${key}`;
      return outcome;
    }
    const sealed = seal(sealing, outcome.answer.body, context(request));
    await tx`
      UPDATE api_idempotency
      SET status_code = ${outcome.answer.statusCode}, response_sealed = ${sealed.ciphertext},
          key_version = ${sealed.keyVersion}
      WHERE scope = ${scope} AND key = ${key}
    `;
    return outcome;
  }) as Promise<Outcome<Refusal>>;
}

/**
 * Takes the key, or finds that it is taken. A concurrent request with the same key waits here for
 * the first to end, at most `waitMs`, so a slow first request never holds every connection.
 */
async function claim(
  tx: postgres.TransactionSql,
  { scope, key, requestHash }: NamedRequest,
  waitMs: number,
): Promise<boolean> {
  try {
    const [, rows] = await Promise.all([
      tx`SELECT set_config('lock_timeout', ${`${waitMs}ms`}, true)`,
      tx`
        INSERT INTO api_idempotency (scope, key, request_hash)
        VALUES (${scope}, ${key}, ${requestHash})
        ON CONFLICT (scope, key) DO NOTHING
        RETURNING key
      `,
      // The wait is for the key only: the work's own locks wait as they always do.
      tx`SET LOCAL lock_timeout TO DEFAULT`,
    ]);
    return rows.length === 1;
  } catch (error) {
    if ((error as { code?: string }).code === LOCK_NOT_AVAILABLE) {
      throw new IdempotencyInProgressError();
    }
    throw error;
  }
}

/** Deletes answers kept longer than IDEMPOTENCY_HOURS. The worker runs it hourly. */
export async function pruneIdempotency(sql: postgres.Sql, now: Date = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - IDEMPOTENCY_HOURS * 3_600_000);
  const deleted = await sql`DELETE FROM api_idempotency WHERE created_at < ${cutoff}`;
  return deleted.count;
}
