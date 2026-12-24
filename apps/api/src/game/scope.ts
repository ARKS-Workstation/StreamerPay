import { createHash } from 'node:crypto';

import { TypeBoxValidatorCompiler } from '@fastify/type-provider-typebox';
import {
  GAME_OPERATIONS,
  IDEMPOTENCY_KEY_PATTERN,
  type GameOperation,
  type GameOperationId,
  type LicenceKind,
  type OperationRequest,
  type OperationResponse,
} from '@sp/api-contract';
import {
  answerOnce,
  IdempotencyInProgressError,
  IdempotencyKeyReusedError,
  type NamedRequest,
  type Outcome,
} from '@sp/db';
import type { Keyring } from '@sp/domain';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type postgres from 'postgres';
import { Type } from 'typebox';

import { ApiError } from '../errors';
import type { ApiServer } from '../server';
import { gameError } from './errors';

declare module 'fastify' {
  interface FastifyRequest {
    /** Whose licence token the request carries, once checked; null when it carries none. */
    licence: LicenceHolder | null;
  }
}

/** The licence behind a checked licence token (plan 8.3). */
export interface LicenceHolder {
  /** The token's own ID, its `jti`. */
  tokenId: string;
  entitlementId: string;
  /** The game's permanent ID, its slug. */
  game: string;
  kind: LicenceKind;
  installId: string;
}

/**
 * Reads the licence token of a request: whose it is, null when there is none, or the contract's
 * error for one that does not hold. What an operation then asks of it is the scope's work.
 */
export type LicenceReader = (request: FastifyRequest) => Promise<LicenceHolder | null>;

type Operation<Id extends GameOperationId> = (typeof GAME_OPERATIONS)[Id];

/** What a handler is given: a request that keeps the contract, and the database. */
export interface GameCall<Id extends GameOperationId> extends OperationRequest<Id> {
  /**
   * For a POST, the transaction in which its answer is kept. Everything the handler reads and
   * writes goes through it, and nothing through another connection.
   */
  db: Operation<Id>['method'] extends 'POST' ? postgres.TransactionSql : postgres.Sql;
  licence: Operation<Id>['auth'] extends 'none'
    ? null
    : Operation<Id>['auth'] extends 'licence_optional'
      ? LicenceHolder | null
      : LicenceHolder;
  request: FastifyRequest;
}

export interface GameRoute<Id extends GameOperationId> {
  /** Runs before the transaction and before a repeat is looked up: the rate limits. */
  before?: readonly ((request: FastifyRequest, reply: FastifyReply) => Promise<void>)[];
  /**
   * Answers the request. Throwing an ApiError undoes everything the handler wrote. Returning one
   * keeps what it wrote and refuses all the same: a poll that came too soon is still counted.
   */
  handle: (call: GameCall<Id>) => Promise<OperationResponse<Id> | ApiError>;
}

/** Where the game API's operations are put: only by name, so none can miss what the scope adds. */
export interface GameApi {
  on<Id extends GameOperationId>(id: Id, route: GameRoute<Id>): void;
}

export interface GameScopeOptions {
  sql: postgres.Sql;
  /** Seals the answers kept for repeats, which can hold tokens. */
  sealing: Keyring;
  /** Needed by every operation that takes a licence token. */
  readLicence?: LicenceReader;
  operations: (api: GameApi) => void;
}

const PREFIX = '/v1/game';
const JSON_TYPE = 'application/json; charset=utf-8';
/** Room for a batch of offline play; what is larger is sent in parts. */
export const GAME_BODY_LIMIT = 1_048_576;

/**
 * The game API (plan 8), as a plugin under /v1/game. Each operation takes its path, its schemas and
 * its rules from the contract, so the server and `openapi.v1.json` cannot differ. The scope gives
 * every one of them:
 *
 * - strict JSON: the types in a body are never converted, and the contract's error codes;
 * - the licence token check, before the body is read, and that the licence is of the kind and for
 *   the game the request is about;
 * - for a POST, the `Idempotency-Key` (plan 8.1, 4.2): one transaction holds the key, the answer
 *   and all the handler wrote, and a repeat gets the first answer byte for byte;
 * - `Cache-Control: no-store`, since answers hold tokens.
 *
 * Its routes skip the CSRF check and cannot read the session cookie: games are not browsers.
 */
export function gameScope({ sql, sealing, readLicence, operations }: GameScopeOptions) {
  return async (scope: ApiServer) => {
    scope.setValidatorCompiler(TypeBoxValidatorCompiler);
    scope.decorateRequest('licence', null);
    scope.addHook('onRequest', async (_request, reply) => {
      reply.header('cache-control', 'no-store');
    });
    keepExactJson(scope);

    operations({
      on(id, route) {
        const operation: GameOperation = GAME_OPERATIONS[id];
        if (operation.auth !== 'none' && !readLicence) {
          throw new Error(`${id} takes a licence token: pass readLicence to gameScope`);
        }
        const { method, params, query, body, response } = operation;
        // The types are the contract's; within Fastify the schemas are only data.
        const handle = route.handle as (call: unknown) => Promise<object | ApiError>;
        const call = (request: FastifyRequest, db: postgres.Sql | postgres.TransactionSql) =>
          handle({
            params: request.params,
            query: request.query,
            body: request.body,
            db,
            licence: request.licence,
            request,
          });

        scope.route({
          method,
          url: operation.path.slice(PREFIX.length).replace(/\{(\w+)\}/g, ':$1'),
          config: { csrf: false },
          schema: {
            ...(params ? { params } : {}),
            ...(query ? { querystring: query } : {}),
            ...(body ? { body } : {}),
            ...(method === 'POST' ? { headers: IdempotencyHeaders } : {}),
            response: { 200: response },
          },
          onRequest: async (request) => {
            if (operation.auth === 'none' || !readLicence) return;
            request.licence = await readLicence(request);
            requireLicence(operation, request.licence);
          },
          preHandler: [requireOwnGame, ...(route.before ?? [])],
          handler: async (request, reply) => {
            if (method === 'GET') {
              const result = await call(request, sql);
              if (result instanceof ApiError) throw result;
              return result;
            }
            const named = nameRequest(id, operation, request);
            const outcome = await once(sql, sealing, named, async (tx) => {
              const result = await call(request, tx);
              if (result instanceof ApiError) return { refusal: result };
              // Written out once, by the contract's schema: these bytes go out now and at a repeat.
              const text = reply.serialize(result);
              return { answer: { statusCode: 200, body: Buffer.from(text as string, 'utf8') } };
            });
            if ('refusal' in outcome) throw outcome.refusal;
            if (outcome.repeated) request.log.info('answered a repeated request again');
            reply.header('content-type', JSON_TYPE);
            // The contract has one success for every operation: 200.
            return reply.status(outcome.answer.statusCode as 200).send(outcome.answer.body);
          },
        });
      },
    });
  };
}

function requireLicence({ auth }: GameOperation, licence: LicenceHolder | null): void {
  if (!licence && auth !== 'licence_optional') throw gameError('licence_required');
  if (auth === 'creator_licence' && licence?.kind !== 'creator') {
    throw gameError('wrong_licence_kind');
  }
}

/** A licence is for one game, wherever the request names it: in its path or in its body. */
async function requireOwnGame(request: FastifyRequest): Promise<void> {
  const { licence } = request;
  if (!licence) return;
  for (const named of [request.params, request.body] as ({ game?: string } | undefined)[]) {
    if (named?.game !== undefined && named.game !== licence.game) throw gameError('wrong_game');
  }
}

const IdempotencyHeaders = Type.Object({
  'idempotency-key': Type.Optional(Type.String({ pattern: IDEMPOTENCY_KEY_PATTERN })),
});

/**
 * Only JSON is read. The bytes are kept for the request's fingerprint, and a body that is not JSON
 * is refused with the contract's own code.
 */
function keepExactJson(scope: ApiServer): void {
  const parse = scope.getDefaultJsonParser('error', 'error');
  scope.removeAllContentTypeParsers();
  scope.addContentTypeParser(
    'application/json',
    { parseAs: 'buffer', bodyLimit: GAME_BODY_LIMIT },
    (request, bytes, done) => {
      request.rawBody = bytes as Buffer;
      parse(request, bytes.toString('utf8'), (error, value) => {
        if (error) done(gameError('invalid_request', { message: 'The body is not valid JSON.' }));
        else done(null, value);
      });
    },
  );
}

/**
 * How a repeat of this request is known, or null without an `Idempotency-Key`. The scope names the
 * operation and the caller: the install in the body where the operation has one (it is asked for
 * before there is a licence), and otherwise the licence and its install. The fingerprint covers the
 * path and the exact body.
 */
function nameRequest(
  id: GameOperationId,
  operation: GameOperation,
  request: FastifyRequest,
): NamedRequest | null {
  const key = request.headers['idempotency-key'];
  if (typeof key !== 'string') return null;
  const requestHash = createHash('sha256')
    .update(`${operation.method} ${request.url}\n`)
    .update(request.rawBody ?? '')
    .digest('hex');
  return { scope: `game:${id}:${callerOf(id, operation, request)}`, key, requestHash };
}

function callerOf(id: GameOperationId, operation: GameOperation, request: FastifyRequest): string {
  if (operation.body && 'install_id' in operation.body.properties) {
    return `install:${(request.body as { install_id: string }).install_id.toLowerCase()}`;
  }
  const { licence } = request;
  if (!licence) throw new Error(`${id} names no caller: it has neither an install nor a licence`);
  return `licence:${licence.entitlementId}:${licence.installId}`;
}

async function once(
  sql: postgres.Sql,
  sealing: Keyring,
  named: NamedRequest | null,
  work: (tx: postgres.TransactionSql) => Promise<Outcome<ApiError>>,
): Promise<Outcome<ApiError>> {
  try {
    return await answerOnce(sql, named, { sealing }, work);
  } catch (error) {
    if (error instanceof IdempotencyKeyReusedError) throw gameError('idempotency_key_reused');
    if (error instanceof IdempotencyInProgressError) {
      throw gameError('idempotency_in_progress', { retryAfterSeconds: 1 });
    }
    throw error;
  }
}
