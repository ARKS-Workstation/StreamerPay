import { IDEMPOTENCY_HOURS, OFFLINE_QUEUE_DAYS } from '@sp/config';
import type { TObject, TSchema } from 'typebox';

import * as activation from './activation';
import * as badge from './badge';
import { ErrorCode, ErrorResponse, GAME_ERRORS, type GameErrorCode } from './errors';
import {
  GAME_OPERATION_IDS,
  GAME_OPERATIONS,
  operationErrors,
  type GameOperation,
  type OperationAuth,
} from './operations';
import * as play from './play';
import * as releases from './releases';
import * as shared from './schema';

/** A JSON value as it appears in the OpenAPI file. */
export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
export type JsonObject = Record<string, Json>;

const API_DESCRIPTION = `The API the games use to activate, update, count playtime, report crashes and show the badge.

**The first rule: never stop a player because this API is down.** After activation, everything here runs in the background. A game with a valid licence token plays offline, whatever this API answers or fails to answer.

### Requests and answers
- HTTPS and JSON. Send \`Content-Type: application/json\` with every body.
- Times are UTC, as in \`2027-03-01T18:30:00Z\`. Sizes are in bytes.
- New fields may be added to any answer. Ignore the ones you do not know.
- An answer that is not JSON of the shape given here did not come from this API, whatever its status. Treat it as a network failure.
- Every answer has an \`X-Request-Id\` header. Log it.

### Errors
- Every error has the same body (\`ErrorResponse\`). Decide by \`code\`. Treat a code you do not know by its HTTP status.
- The polling codes are those of RFC 8628, in this same body.

### Repeating a request
- Repeat after a network failure, \`409 idempotency_in_progress\`, \`429\` and \`5xx\`. Wait 2 seconds, then twice as long each time, up to 5 minutes, with some randomness. When there is a \`Retry-After\` header, wait at least that long.
- After any other error, repeat only if its code says so.
- Every POST accepts an \`Idempotency-Key\`. With it, a repeat after a lost answer never does anything twice.
- What cannot be sent waits on the device for up to ${OFFLINE_QUEUE_DAYS} days.
`;

const TAG_DESCRIPTIONS: Record<GameOperation['tag'], string> = {
  Activation: 'Turning an install into a licensed one, and keeping its licence token fresh.',
  Updates: 'Signed releases and their downloads.',
  Playtime: 'Sessions, heartbeats, offline play and chapters.',
  Crashes: 'Crash reports and their logs.',
  Badge: 'The in-game badge of a creator licence.',
};

const STATUS_TEXT: Record<number, string> = {
  400: 'The request cannot be carried out.',
  401: 'The licence token is missing or not valid.',
  403: 'The licence does not allow this.',
  404: 'There is no such thing.',
  409: 'It clashes with something else.',
  413: 'The body is too large.',
  415: 'The body is not JSON.',
  422: 'The key was used for another request.',
  429: 'Too many requests.',
  500: 'Something failed on our side.',
};

/** Every schema with a name, which the file lists once and refers to everywhere else. */
function namedSchemas(): Map<string, TSchema> {
  const named = new Map<string, TSchema>();
  for (const value of [shared, activation, releases, play, badge, { ErrorCode, ErrorResponse }]
    .flatMap((module) => Object.values(module) as unknown[])
    .filter((value): value is TSchema => typeof value === 'object' && value !== null)) {
    const { title } = value as { title?: unknown };
    if (typeof title !== 'string') continue;
    if (named.has(title)) throw new Error(`Two schemas are named ${title}`);
    named.set(title, value);
  }
  return named;
}

const plain = (schema: unknown): Json => JSON.parse(JSON.stringify(schema)) as Json;
const isObject = (value: Json | undefined): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const without = (object: JsonObject, key: string): JsonObject =>
  Object.fromEntries(Object.entries(object).filter(([name]) => name !== key));

/**
 * Turns a TypeBox schema into the file's form: each named schema inside it becomes a reference, with
 * the description of that one use beside it. A schema that uses a name but differs from the named
 * one is a mistake, so it is refused.
 */
class References {
  readonly #named = new Map<string, JsonObject>();
  readonly #used = new Set<string>();

  constructor(named: ReadonlyMap<string, TSchema>) {
    for (const [title, schema] of named) this.#named.set(title, plain(schema) as JsonObject);
  }

  convert(schema: TSchema | Json): Json {
    return this.#visit(plain(schema));
  }

  /** The schemas that were referred to, and all they refer to, by name. */
  components(): JsonObject {
    const done: JsonObject = {};
    // Converting one component can refer to others, so this runs until nothing new turns up.
    for (let grew = true; grew;) {
      grew = false;
      for (const title of [...this.#used].filter((name) => !(name in done))) {
        done[title] = this.#children(without(this.#schema(title), 'title'));
        grew = true;
      }
    }
    return Object.fromEntries(Object.entries(done).sort(([a], [b]) => (a < b ? -1 : 1)));
  }

  #schema(title: string): JsonObject {
    const schema = this.#named.get(title);
    if (!schema) throw new Error(`No exported schema is named ${title}`);
    return schema;
  }

  #visit(node: Json): Json {
    if (Array.isArray(node)) return node.map((item) => this.#visit(item));
    if (!isObject(node)) return node;
    if (typeof node.title !== 'string') return this.#children(node);
    const canonical = this.#schema(node.title);
    if (
      JSON.stringify(without(node, 'description')) !==
      JSON.stringify(without(canonical, 'description'))
    ) {
      throw new Error(`A schema named ${node.title} differs from the exported one`);
    }
    this.#used.add(node.title);
    return {
      $ref: `#/components/schemas/${node.title}`,
      ...(node.description !== canonical.description && node.description !== undefined
        ? { description: node.description }
        : {}),
    };
  }

  #children(node: JsonObject): JsonObject {
    return Object.fromEntries(
      Object.entries(node).map(([key, value]) => [
        key,
        // Examples and constants are data, not schemas.
        key === 'const' || key === 'enum' || key === 'default' ? value : this.#visit(value),
      ]),
    );
  }
}

const SECURITY: Record<OperationAuth, Json> = {
  none: [],
  licence: [{ licenceToken: [] }],
  creator_licence: [{ licenceToken: ['creator'] }],
  licence_optional: [{ licenceToken: [] }, {}],
};

const REQUEST_ID = { 'X-Request-Id': { $ref: '#/components/headers/RequestId' } };
const RETRY_AFTER = { 'Retry-After': { $ref: '#/components/headers/RetryAfter' } };
/** The errors whose answers say how long to wait. */
const WAITS: readonly GameErrorCode[] = ['slow_down', 'idempotency_in_progress', 'rate_limited'];

function parameters(
  place: 'path' | 'query',
  schema: TObject | undefined,
  references: References,
): Json[] {
  if (!schema) return [];
  const { properties, required = [] } = plain(schema) as {
    properties: JsonObject;
    required?: string[];
  };
  return Object.entries(properties).map(([name, property]) => {
    const converted = references.convert(property) as JsonObject;
    const { description } = property as JsonObject;
    return {
      name,
      in: place,
      required: required.includes(name),
      ...(description === undefined ? {} : { description }),
      schema: without(converted, 'description'),
    };
  });
}

/** One status an operation can answer with, and the codes it can carry. */
function errorResponse(status: number, codes: readonly GameErrorCode[]): JsonObject {
  return {
    description: [
      STATUS_TEXT[status] ?? 'An error.',
      '',
      ...codes.map((code) => `- \`${code}\`: ${GAME_ERRORS[code].meaning}`),
    ].join('\n'),
    headers: {
      ...REQUEST_ID,
      ...(codes.some((code) => WAITS.includes(code)) ? RETRY_AFTER : {}),
    },
    content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
    'x-error-codes': [...codes],
  };
}

/** An operation's errors by status. A status with a single code is a shared response of that name. */
function errorResponses(definition: GameOperation, sharedResponses: JsonObject): JsonObject {
  const byStatus = new Map<number, GameErrorCode[]>();
  for (const code of operationErrors(definition)) {
    const { status } = GAME_ERRORS[code];
    byStatus.set(status, [...(byStatus.get(status) ?? []), code]);
  }
  const responses: JsonObject = {};
  for (const [status, codes] of [...byStatus].sort(([a], [b]) => a - b)) {
    const [only] = codes;
    if (codes.length > 1 || !only) {
      responses[status] = errorResponse(status, codes);
      continue;
    }
    sharedResponses[only] ??= errorResponse(status, codes);
    responses[status] = { $ref: `#/components/responses/${only}` };
  }
  return responses;
}

function describeOperation(
  id: string,
  definition: GameOperation,
  references: References,
  sharedResponses: JsonObject,
): Json {
  const { example } = definition;
  return {
    operationId: id,
    tags: [definition.tag],
    summary: definition.summary,
    description: definition.description,
    security: SECURITY[definition.auth],
    parameters: [
      ...parameters('path', definition.params, references),
      ...parameters('query', definition.query, references),
      ...(definition.method === 'POST' ? [{ $ref: '#/components/parameters/IdempotencyKey' }] : []),
    ],
    ...(definition.body
      ? {
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: references.convert(definition.body),
                example: plain(example.body),
              },
            },
          },
        }
      : {}),
    responses: {
      200: {
        description: 'Done.',
        headers: REQUEST_ID,
        content: {
          'application/json': {
            schema: references.convert(definition.response),
            example: plain(example.response),
          },
        },
      },
      ...errorResponses(definition, sharedResponses),
    },
  };
}

/** The whole contract as an OpenAPI 3.1 document. The same input always gives the same document. */
export function openApiDocument(): JsonObject {
  const references = new References(namedSchemas());
  const paths: Record<string, JsonObject> = {};
  const responses: JsonObject = {};
  for (const id of GAME_OPERATION_IDS) {
    const definition: GameOperation = GAME_OPERATIONS[id];
    const path = (paths[definition.path] ??= {});
    path[definition.method.toLowerCase()] = describeOperation(
      id,
      definition,
      references,
      responses,
    );
  }
  // What only the tokens and manifests hold inside them, and the error body.
  for (const schema of [
    activation.LicenceHeader,
    activation.LicenceClaims,
    releases.ReleaseManifest,
    ErrorResponse,
  ]) {
    references.convert(schema);
  }

  return {
    openapi: '3.1.0',
    info: {
      title: 'StreamerPay game API',
      version: '1.0.0',
      description: API_DESCRIPTION,
    },
    servers: [
      {
        url: 'https://{host}',
        description: 'The live service. The SDK settings name the host.',
        variables: { host: { default: 'streamerpay.example' } },
      },
    ],
    tags: Object.entries(TAG_DESCRIPTIONS).map(([name, description]) => ({ name, description })),
    paths,
    components: {
      securitySchemes: {
        licenceToken: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
          description:
            'The licence token of `POST /v1/game/token`, as `Authorization: Bearer <token>`. ' +
            '`creator` marks what needs a licence of kind `creator`.',
        },
      },
      parameters: {
        IdempotencyKey: {
          name: 'Idempotency-Key',
          in: 'header',
          required: false,
          description: [
            'Names this request, so that repeating it is safe. Use a new random UUID for each new ' +
              'request, and the same one when you repeat a request whose answer was lost.',
            '',
            '- A repeat with the same key and the same body, byte for byte, gets the first answer ' +
              'again. Nothing is created or counted twice.',
            '- The same key with another body gets `422 idempotency_key_reused`.',
            `- Successful answers are kept for ${IDEMPOTENCY_HOURS} hours. Errors are not kept, so ` +
              'a request that failed can be repeated with the same key.',
          ].join('\n'),
          schema: { type: 'string', pattern: shared.IDEMPOTENCY_KEY_PATTERN },
        },
      },
      headers: {
        RequestId: {
          description: 'Names this request in the server’s logs.',
          schema: { type: 'string' },
        },
        RetryAfter: {
          description: 'Seconds to wait before the next try.',
          schema: { type: 'integer', minimum: 1 },
        },
      },
      responses,
      schemas: references.components(),
    },
  };
}

/** The text of `openapi.v1.json`. */
export const renderOpenApi = (): string => `${JSON.stringify(openApiDocument(), null, 2)}\n`;
