import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { USER_CODE_ALPHABET } from '@sp/config';
import type { TSchema } from 'typebox';
import { Value } from 'typebox/value';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { firstDifference, main, OPENAPI_FILE } from './cli';
import {
  BadgeEvent,
  BadgeEventsResponse,
  BadgeSettings,
  GAME_ERROR_CODES,
  GAME_ERRORS,
  GAME_OPERATION_IDS,
  GAME_OPERATIONS,
  operationErrors,
  Timestamp,
  UserCode,
  Uuid,
  Version,
  type GameErrorCode,
  type GameOperation,
} from './index';
import { openApiDocument, renderOpenApi, type Json, type JsonObject } from './openapi';

const DOCS = join(import.meta.dirname, '..', '..', '..', 'docs');
const document = openApiDocument();

const operations = GAME_OPERATION_IDS.map(
  (id): [string, GameOperation] => [id, GAME_OPERATIONS[id]] as const,
);

/** The file's own entry for an operation. */
function entry({ path, method }: GameOperation): JsonObject {
  const paths = document.paths as Record<string, JsonObject>;
  return paths[path]?.[method.toLowerCase()] as JsonObject;
}

const follow = (ref: string): Json | undefined =>
  ref
    .replace(/^#\//, '')
    .split('/')
    .reduce<Json | undefined>((node, key) => (node as JsonObject | undefined)?.[key], document);

/** An operation's responses, with shared ones looked up. */
function responses(definition: GameOperation): Record<string, JsonObject> {
  return Object.fromEntries(
    Object.entries(entry(definition).responses as Record<string, JsonObject>).map(
      ([status, response]) => [
        status,
        typeof response.$ref === 'string' ? (follow(response.$ref) as JsonObject) : response,
      ],
    ),
  );
}

const codes = (definition: GameOperation, status: number): GameErrorCode[] =>
  (responses(definition)[status]?.['x-error-codes'] ?? []) as GameErrorCode[];

function everyRef(node: Json | undefined): string[] {
  if (Array.isArray(node)) return node.flatMap(everyRef);
  if (typeof node !== 'object' || node === null) return [];
  return Object.entries(node).flatMap(([key, value]) =>
    key === '$ref' && typeof value === 'string' ? [value] : everyRef(value),
  );
}

describe('the game API contract (plan 8.1, 8.2)', () => {
  it('has every endpoint of plan 8.2, with its query, and no other', async () => {
    const plan = await readFile(join(DOCS, 'build-plan.md'), 'utf8');
    const section = plan.slice(plan.indexOf('### 8.2 Endpoints'), plan.indexOf('### 8.3 '));
    const planned = [
      ...section.matchAll(/^\| `(GET|POST) (\/v1\/game\/[^`?]+)(?:\?([^`]*))?` \|/gm),
    ].map(([, method, path, query]) => ({
      call: `${method} ${path}`,
      query: (query ?? '').split('&').filter(Boolean).sort(),
    }));
    expect(planned).toHaveLength(13);

    const ours = operations.map(([, definition]) => ({
      call: `${definition.method} ${definition.path}`,
      query: Object.keys(definition.query?.properties ?? {})
        .map((name) => `${name}=`)
        .sort(),
    }));
    const byCall = (a: { call: string }, b: { call: string }) => a.call.localeCompare(b.call);
    expect(ours.sort(byCall)).toEqual(planned.sort(byCall));

    // The document has the same calls, and names each one.
    const documented = Object.entries(document.paths as Record<string, JsonObject>).flatMap(
      ([path, methods]) => Object.keys(methods).map((method) => `${method.toUpperCase()} ${path}`),
    );
    expect(documented.sort()).toEqual(planned.map(({ call }) => call).sort());
    expect(operations.map(([, definition]) => entry(definition).operationId)).toEqual(
      operations.map(([id]) => id),
    );
  });

  it('documents Idempotency-Key on every POST, and only there', () => {
    const reference = { $ref: '#/components/parameters/IdempotencyKey' };
    for (const [id, definition] of operations) {
      const parameters = entry(definition).parameters as Json[];
      expect(
        parameters.filter((parameter) => everyRef(parameter).includes(reference.$ref)),
        id,
      ) //
        .toEqual(definition.method === 'POST' ? [reference] : []);
    }
    expect(follow('#/components/parameters/IdempotencyKey')).toMatchObject({
      name: 'Idempotency-Key',
      in: 'header',
      required: false,
    });
  });

  it("documents each endpoint's errors: RFC 8628, 403, 422 and 429", () => {
    expect(codes(GAME_OPERATIONS.exchangeDeviceCode, 400)).toEqual(
      expect.arrayContaining([
        'authorization_pending',
        'slow_down',
        'expired_token',
        'access_denied',
      ]),
    );
    for (const [id, definition] of operations) {
      expect(codes(definition, 429), id).toEqual(['rate_limited']);
      expect(codes(definition, 422), id).toEqual(
        definition.method === 'POST' ? ['idempotency_key_reused'] : [],
      );
      if (definition.auth !== 'none') {
        expect(codes(definition, 401), id).toEqual(
          expect.arrayContaining(['licence_invalid', 'licence_expired', 'licence_revoked']),
        );
        expect(codes(definition, 403), id).toEqual(
          expect.arrayContaining(['licence_suspended', 'licence_ended']),
        );
      }
    }
    // The two calls that hand out tokens refuse an ended licence with 403 too.
    for (const id of ['exchangeDeviceCode', 'refreshLicence'] as const) {
      expect(codes(GAME_OPERATIONS[id], 403)).toContain('licence_ended');
    }
    expect(codes(GAME_OPERATIONS.getCreatorBadge, 403)).toContain('wrong_licence_kind');

    // Each code sits under its own status, and every code is used somewhere.
    const used = new Set<GameErrorCode>();
    for (const [id, definition] of operations) {
      const listed = Object.entries(responses(definition)).flatMap(([status, response]) =>
        ((response['x-error-codes'] ?? []) as GameErrorCode[]).map((code) => [status, code]),
      );
      expect(listed.map(([, code]) => code).sort(), id).toEqual(operationErrors(definition).sort());
      for (const [status, code] of listed as [string, GameErrorCode][]) {
        expect(GAME_ERRORS[code].status).toBe(Number(status));
        used.add(code);
      }
    }
    expect([...used].sort()).toEqual([...GAME_ERROR_CODES].sort());
  });

  it('has examples that match their schemas', () => {
    for (const [id, definition] of operations) {
      const { example } = definition;
      for (const part of ['params', 'query', 'body', 'response'] as const) {
        const schema = definition[part];
        expect(schema !== undefined, `${id} ${part}`).toBe(example[part] !== undefined);
        if (schema) expect([...Value.Errors(schema, example[part])], `${id} ${part}`).toEqual([]);
      }
    }
  });

  it('refers only to what it holds, holds only what it uses, and declares its path parameters', () => {
    const refs = new Set(everyRef(document));
    for (const ref of refs) expect(follow(ref), ref).toBeDefined();
    const components = document.components as Record<string, JsonObject>;
    for (const group of ['parameters', 'headers', 'responses', 'schemas']) {
      const unused = Object.keys(components[group] as JsonObject).filter(
        (name) => !refs.has(`#/components/${group}/${name}`),
      );
      // What the tokens and manifests hold inside them is described, not referred to.
      expect(unused).toEqual(
        group === 'schemas' ? ['LicenceClaims', 'LicenceHeader', 'ReleaseManifest'] : [],
      );
    }
    for (const [id, definition] of operations) {
      const inPath = [...definition.path.matchAll(/\{(\w+)\}/g)].map(([, name]) => name);
      const declared = (entry(definition).parameters as JsonObject[])
        .filter((parameter) => parameter.in === 'path')
        .map((parameter) => parameter.name);
      expect(declared, id).toEqual(inPath);
    }
  });

  it('AT-37 gives the badge no field for money, a country or a buyer', () => {
    expect(Object.keys(BadgeSettings.properties).sort()).toEqual(
      [
        'code',
        'enabled',
        'label',
        'opacity',
        'position',
        'sale_flash',
        'site',
        'size',
        'tag',
        'text',
      ].sort(),
    );
    expect(Object.keys(BadgeEvent.properties).sort()).toEqual([
      'game',
      'id',
      'occurred_at',
      'test',
    ]);
    expect(Object.keys(BadgeEventsResponse.properties).sort()).toEqual([
      'cursor',
      'events',
      'interval',
    ]);
  });
});

describe('the shared formats', () => {
  const accepts = (schema: TSchema, values: string[]) =>
    values.filter((value) => Value.Check(schema, value));

  it('takes only what the database takes', () => {
    const uuid = '7f9c24e8-3b1a-4c7d-9e52-0a6b8c4d1f30';
    expect(
      accepts(Uuid, [
        uuid,
        uuid.toUpperCase(),
        `urn:uuid:${uuid}`,
        `{${uuid}}`,
        uuid.replaceAll('-', ''),
      ]),
    ).toEqual([uuid, uuid.toUpperCase()]);
    expect(accepts(UserCode, ['WDJBMJHT', 'WDJB-MJHT', 'wdjbmjht', 'WDJBMJHA', 'WDJBMJH'])).toEqual(
      ['WDJBMJHT'],
    );
    expect(accepts(Version, ['1.3.0', '1.3.0-beta.2', '1.3', 'v1.3.0', '1.3.0 '])).toEqual([
      '1.3.0',
      '1.3.0-beta.2',
    ]);
  });

  it("spells user codes with the design's 20 consonants (design Appendix B 6)", async () => {
    const design = await readFile(join(DOCS, 'design.md'), 'utf8');
    const appendix = design.slice(design.indexOf('Appendix B', design.indexOf('Appendix A')));
    expect(appendix).toContain(`\`${USER_CODE_ALPHABET}\``);
    const letters = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'];
    expect(letters.filter((letter) => Value.Check(UserCode, letter.repeat(8))).join('')).toBe(
      USER_CODE_ALPHABET,
    );
  });

  it('takes times only in UTC, and only real ones', () => {
    expect(
      accepts(Timestamp, [
        '2027-03-01T18:30:00Z',
        '2027-03-01T18:30:00.123Z',
        '2028-02-29T00:00:00Z',
        '2027-02-29T00:00:00Z',
        '2027-03-01T18:30:00+04:00',
        '2027-03-01T18:30:60Z',
        '2027-03-01 18:30:00Z',
        '2027-03-01',
      ]),
    ).toEqual(['2027-03-01T18:30:00Z', '2027-03-01T18:30:00.123Z', '2028-02-29T00:00:00Z']);
  });
});

describe('pnpm api:contract', () => {
  const made: string[] = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const folder of made.splice(0)) await rm(folder, { recursive: true, force: true });
  });

  it('committed the file the schemas generate', async () => {
    expect(await firstDifference(OPENAPI_FILE)).toBeNull();
  });

  it('fails the check for a missing or changed file, and passes once it is written', async () => {
    const said = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const folder = await mkdtemp(join(tmpdir(), 'sp-contract-'));
    made.push(folder);
    const file = join(folder, 'openapi.v1.json');

    expect(await main(['--check'], file)).toBe(1);
    expect(said).toHaveBeenLastCalledWith(expect.stringContaining('the file is missing'));

    expect(await main([], file)).toBe(0);
    expect(await main(['--check'], file)).toBe(0);

    await writeFile(file, renderOpenApi().replace('"openapi": "3.1.0"', '"openapi": "3.0.0"'));
    expect(await main(['--check'], file)).toBe(1);
    expect(said).toHaveBeenLastCalledWith(expect.stringContaining('on line 2.'));
  });
});
