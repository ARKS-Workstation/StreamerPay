import { GAME_OPERATIONS, type GameErrorCode, type GameOperation } from '@sp/api-contract';
import type { TSchema } from 'typebox';
import { Value } from 'typebox/value';

import { check } from './rules';
import type { Exchange } from './wire';

/** Errors that a game gets only when its request is wrong, whatever happened before. */
const ITS_OWN_FAULT: readonly GameErrorCode[] = [
  'invalid_request',
  'unsupported_media_type',
  'payload_too_large',
  'idempotency_key_reused',
  'licence_required',
  'licence_invalid',
  'wrong_game',
  'wrong_licence_kind',
  'game_not_found',
];

/** No game has to send more of one request than this, but for the polls of an activation. */
const AT_MOST_IN_A_MINUTE = 10;

const RANDOM_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * What holds for every request of one install, whatever the scenario is about: each is one of the
 * contract's, sends nothing that the contract does not list, and does not come over and over. Gives
 * the install IDs it had, the first one first. `earlier` has those of the installs before it.
 */
export function houseRules(exchanges: readonly Exchange[], earlier: ReadonlySet<string>): string[] {
  const installs: string[] = [];
  /** The server has said that another computer has the same install. */
  let copied = false;
  for (const exchange of exchanges) {
    const { asked, method, path, headers, body, code } = exchange;
    check(asked !== 'unknown', `It sends \`${method} ${path}\`, which is not in the contract.`);
    if (asked === 'uploadFile' || asked === 'readFile') {
      check(
        headers.authorization === undefined,
        'It sends its licence token along when it uploads or downloads a file. The address is ' +
          'all it needs there.',
      );
      continue;
    }
    const problem = notInContract(GAME_OPERATIONS[asked], exchange);
    check(!problem, `Its \`${asked}\` request is not as the contract has it: ${problem}.`);
    check(
      !ITS_OWN_FAULT.some((fault) => fault === code) || asksForEarlyBuilds(exchange),
      `Its \`${asked}\` request gets \`${code}\`.`,
    );
    const install = (body as { install_id?: string } | null)?.install_id?.toLowerCase();
    // A crash from before it got another ID may be reported afterwards.
    const known = asked === 'reportCrash' && installs.includes(install ?? '');
    if (install !== undefined && install !== installs.at(-1) && !known) {
      check(
        installs.length === 0 || copied,
        'It changes its install ID. There is one for each install, until `refresh_token_reused` ' +
          'says that another computer has the same.',
      );
      check(RANDOM_UUID.test(install), 'Its install ID is no random UUID (version 4).');
      check(
        !earlier.has(install) && !installs.includes(install),
        'It has the install ID of an earlier install on this device. Each install makes a random ' +
          'one.',
      );
      installs.push(install);
      copied = false;
    }
    if (code === 'refresh_token_reused') copied = true;
  }
  for (const asked of new Set(exchanges.map((exchange) => exchange.asked))) {
    const times = exchanges.filter((one) => one.asked === asked).map(({ at }) => at.getTime());
    check(
      asked === 'exchangeDeviceCode' ||
        times.every((time, i) => time - (times[i - AT_MOST_IN_A_MINUTE] ?? -Infinity) >= 60_000),
      `It sends \`${asked}\` more than ${AT_MOST_IN_A_MINUTE} times in a minute. Wait before you ` +
        'repeat a request, and repeat none whose answer was a no.',
    );
  }
  return installs;
}

/**
 * Whether somebody still has early builds is something that only the server knows: no licence token
 * says so. So a game may ask for them and hear a no.
 */
const asksForEarlyBuilds = ({ asked, query, body, code }: Exchange): boolean =>
  code === 'wrong_licence_kind' &&
  ((asked === 'getManifest' && query.channel === 'early') ||
    (asked === 'createDownload' && (body as { channel?: string } | null)?.channel === 'early'));

function notInContract(
  operation: GameOperation,
  { headers, query, body }: Exchange,
): string | null {
  if (operation.body && !/^application\/json\b/.test(headers['content-type'] ?? '')) {
    return 'the body is not `application/json`';
  }
  const parts: [string, TSchema | undefined, unknown][] = [
    ['query', operation.query, query],
    ['body', operation.body, body],
  ];
  for (const [name, schema, value] of parts) {
    if (!schema) {
      if (Object.keys(value ?? {}).length > 0) return `it has no ${name}`;
      continue;
    }
    const [problem] = Value.Errors(schema, value);
    if (problem) return `\`${name}${problem.instancePath}\` ${problem.message}`;
    const extra = unlisted(schema, value, name);
    if (extra) return `it has no \`${extra}\``;
  }
  return null;
}

/** The first field that the schema does not list. */
function unlisted(schema: TSchema, value: unknown, path: string): string | null {
  const { properties, items } = schema as {
    properties?: Record<string, TSchema>;
    items?: TSchema;
  };
  const found = (inner: TSchema | undefined, part: unknown, name: string) =>
    inner ? unlisted(inner, part, name) : null;
  if (Array.isArray(value)) {
    for (const [i, item] of value.entries()) {
      const extra = found(items, item, `${path}[${i}]`);
      if (extra) return extra;
    }
  } else if (properties && typeof value === 'object' && value !== null) {
    for (const [name, part] of Object.entries(value)) {
      if (!(name in properties)) return `${path}.${name}`;
      const extra = found(properties[name], part, `${path}.${name}`);
      if (extra) return extra;
    }
  }
  return null;
}
