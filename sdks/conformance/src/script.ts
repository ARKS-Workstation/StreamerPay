import {
  EulaVersion,
  GAME_OPERATION_IDS,
  LicenceKind,
  Timestamp,
  UserCode,
  Version,
} from '@sp/api-contract';
import { Type, type Static, type TProperties } from 'typebox';
import { Value } from 'typebox/value';

import type { MockWorld } from './mock-world';
import type { Asked, Fault, Wire } from './wire';

/**
 * The mock server for the core tests of an SDK, in whatever language they are (plan 8.6). A test
 * points its SDK at the server, and moves the world around it with `POST /mock`:
 *
 *     { "do": "break", "kind": "down", "times": 3 }
 *
 * Every answer is a `MockState`: what the server has seen since the last `reset`. A command that
 * makes no sense is answered with 400 and `{ "error": "why" }`.
 */
const command = <const Fields extends TProperties>(description: string, fields: Fields) =>
  Type.Object(fields, { description });

const ASKED: Asked[] = [...GAME_OPERATION_IDS, 'uploadFile', 'readFile'];

export const MOCK_COMMANDS = {
  look: command('Change nothing.', {}),
  reset: command('Start over: one person, with one new licence for the `horror` game.', {
    kind: Type.Optional(LicenceKind),
    now: Type.Optional(Timestamp),
  }),
  clock: command("Set the server's clock. Before that it shows the time of this computer.", {
    now: Timestamp,
  }),
  approve: command('Approve the activation that waits under this user code.', {
    user_code: UserCode,
  }),
  turn_down: command('Turn it down.', { user_code: UserCode }),
  remove_device: command('Remove the device from the licence.', {}),
  end_licence: command('End the licence, as a refund does.', {}),
  restore_licence: command('Bring it back, as when the bank sends the refund back.', {}),
  change_eula: command('Bring another licence agreement (EULA) into force.', {
    version: EulaVersion,
  }),
  publish: command('Publish a release for Windows on the `stable` channel.', {
    version: Version,
    manifest_seq: Type.Integer({ minimum: 1 }),
    required: Type.Optional(Type.Boolean()),
    min_supported: Type.Optional(Version),
    notes: Type.Optional(Type.String()),
  }),
  set_badge: command("Change the streamer's badge.", {
    enabled: Type.Boolean(),
    sale_flash: Type.Boolean(),
  }),
  sell: command("Sell a game with the streamer's code.", {}),
  break: command(
    'From now on something goes wrong: `down` answers 503 and no JSON, `unreachable` closes the ' +
      'connection, `lost_answer` does so after the server has done its part, `repeat` delivers ' +
      'the request twice, `hold` does nothing until `mend`, and `answer` gives this answer ' +
      "instead of the server's.",
    {
      kind: Type.Enum(['down', 'unreachable', 'lost_answer', 'repeat', 'hold', 'answer']),
      on: Type.Optional(
        Type.Array(Type.Enum(ASKED), {
          description: 'Only these requests go wrong. All of them, if left out.',
        }),
      ),
      times: Type.Optional(
        Type.Integer({ minimum: 1, description: 'So many times. Until `mend`, if left out.' }),
      ),
      status: Type.Optional(Type.Integer({ minimum: 200, maximum: 599 })),
      headers: Type.Optional(Type.Record(Type.String(), Type.String())),
      body: Type.Optional(Type.Unknown({ description: 'JSON, or HTML as a string.' })),
    },
  ),
  mend: command('Nothing goes wrong any more.', {}),
} as const;

type MockCommandName = keyof typeof MOCK_COMMANDS;
type MockCommand<Name extends MockCommandName> = Static<(typeof MOCK_COMMANDS)[Name]>;

/** What the mock server has seen since the last `reset`. */
export interface MockState {
  now: string;
  played_minutes: number;
  chapters: string[];
  crashes: { id: string; signature_hash: string }[];
  /** Every request, the first one first. */
  requests: {
    at: string;
    /** The operation ID, `uploadFile`, `readFile`, or `unknown`. */
    asked: string;
    method: string;
    path: string;
    headers: Record<string, string>;
    body: unknown;
    /** The status the SDK got, or null if it got no answer. */
    status: number | null;
    code: string | null;
  }[];
}

/** Carries out what a test sends to `/mock`. `files` is where the server is. */
export async function runMockCommand(
  { world, wire, files }: { world: MockWorld; wire: Wire; files: string },
  sent: unknown,
): Promise<MockState> {
  const { do: name, ...fields } = (sent ?? {}) as { do?: string };
  if (name === undefined || !Object.hasOwn(MOCK_COMMANDS, name)) {
    throw new Error(`\`do\` is one of ${Object.keys(MOCK_COMMANDS).join(', ')}`);
  }
  const schema = MOCK_COMMANDS[name as MockCommandName];
  const unlisted = Object.keys(fields).find((field) => !(field in schema.properties));
  if (unlisted) throw new Error(`\`${name}\` has no \`${unlisted}\``);
  const [problem] = Value.Errors(schema, fields);
  if (problem) {
    const field = problem.instancePath.slice(1);
    throw new Error([`\`${name}\`:`, field, problem.message].filter(Boolean).join(' '));
  }
  const run = HANDLERS[name as MockCommandName] as (
    around: { world: MockWorld; wire: Wire; files: string },
    fields: unknown,
  ) => unknown;
  await run({ world, wire, files }, fields);
  return {
    now: world.now.toISOString(),
    played_minutes: await world.playedMinutes(),
    chapters: await world.chapters(),
    crashes: (await world.crashes()).map(({ id, signatureHash }) => ({
      ...{ id, signature_hash: signatureHash },
    })),
    requests: wire.exchanges.map(({ at, asked, method, path, headers, body, got, code }) => ({
      ...{ at: at.toISOString(), asked, method, path, headers, body, status: got, code },
    })),
  };
}

const HANDLERS: {
  [Name in MockCommandName]: (
    around: { world: MockWorld; wire: Wire; files: string },
    fields: MockCommand<Name>,
  ) => unknown;
} = {
  look: () => undefined,
  reset: async ({ world, wire, files }, { kind = 'purchase', now }) => {
    wire.mend();
    wire.forget();
    await world.reset({ kind, now: now === undefined ? null : new Date(now), files });
  },
  clock: ({ world }, { now }) => {
    world.now = new Date(now);
  },
  approve: ({ world }, { user_code }) => world.approve(user_code),
  turn_down: ({ world }, { user_code }) => world.turnDown(user_code),
  remove_device: ({ world }) => world.removeDevice(),
  end_licence: ({ world }) => world.endLicence(),
  restore_licence: ({ world }) => world.restoreLicence(),
  change_eula: ({ world }, { version }) => world.changeEula(version),
  publish: ({ world }, { version, manifest_seq, min_supported, required, notes }) =>
    world.publish({
      ...{ version, manifestSeq: manifest_seq },
      ...(min_supported === undefined ? {} : { minSupported: min_supported }),
      ...(required === undefined ? {} : { required }),
      ...(notes === undefined ? {} : { notes }),
    }),
  set_badge: ({ world }, { enabled, sale_flash }) =>
    world.setBadge({ enabled, saleFlash: sale_flash }),
  sell: ({ world }) => world.sell(),
  break: ({ wire }, { kind, on, times, status = 200, headers, body }) => {
    const fault: Fault =
      kind === 'answer'
        ? { kind, status, ...(headers ? { headers } : {}), body: body as string | object }
        : { kind };
    wire.break(fault, {
      ...(on ? { on } : {}),
      ...(times === undefined ? {} : { times }),
    });
  },
  mend: ({ wire }) => wire.mend(),
};
