import {
  Channel,
  described,
  Eula,
  GameId,
  KeyId,
  LicenceKind,
  nullable,
  Platform,
  Timestamp,
  Uuid,
  Version,
} from '@sp/api-contract';
import { Type, type Static, type TProperties } from 'typebox';
import { Value } from 'typebox/value';

/**
 * The control interface: how the runner drives a game with an SDK in it (plan 8.6). Every sample
 * project has it. The game asks for its commands, so it needs nothing but an HTTP client:
 *
 *     answer = {}
 *     repeat:
 *       command = POST <runner>/control, with `answer` as its JSON body
 *       if command.do is "finish": stop
 *       carry it out
 *       answer = { "id": command.id, "screen": what the player sees now }   (`Screen`)
 *
 * If it cannot carry a command out, `answer` is `{ "id": command.id, "error": "why" }`.
 *
 * - **The clocks.** The SDK has the time from the sample project: that of the device, which `launch`
 *   and `set_clock` set, and one that only runs forward. `wait` and `sleep` move both on, and
 *   nothing else does.
 * - **Requests.** The game answers once its SDK has done all there is to do at this time, and each
 *   request it sent has been answered or has failed.
 */
export const TestPublicKey = Type.Object({
  kid: KeyId,
  public_pem: Type.String({ description: 'As a PEM file.' }),
  n: Type.String({ description: 'The modulus, base64url as in a JWK.' }),
  e: Type.String({ description: 'The exponent, base64url as in a JWK.' }),
});

/** What is built into a game. The TEST keys take the place of the company's. */
export const GameConfig = Type.Object({
  api: Type.String({ description: 'Where the API is: `http://127.0.0.1:4010`, without a path.' }),
  game: GameId,
  platform: Platform,
  channel: Channel,
  version: described(Version, 'The version this build says it is.'),
  issuer: Type.String({ description: 'The `iss` a licence token must have.' }),
  licence_keys: Type.Array(TestPublicKey, { description: 'The current and the next one.' }),
  release_keys: Type.Array(TestPublicKey, { description: 'The current and the next one.' }),
});
export type GameConfig = Static<typeof GameConfig>;

const command = <const Fields extends TProperties>(description: string, fields: Fields) =>
  Type.Object(fields, { description });

/** Every command, with what the game does then. In JSON it also has an `id`, and its name in `do`. */
export const COMMANDS = {
  launch: command('Start the game. It is not running when this comes.', {
    fresh: Type.Boolean({
      description:
        'True: it was just installed. Forget all that was stored, the install ID too. False: it ' +
        'finds what it stored before.',
    }),
    now: described(Timestamp, "The device's clock."),
    network: Type.Boolean({ description: 'As in the command `network`.' }),
    at_once: Type.Boolean({
      description:
        'True: answer with the first screen the player sees, without waiting for any request.',
    }),
    config: GameConfig,
  }),
  network: command('The device gets a network, or loses it.', {
    up: Type.Boolean({
      description:
        'False: the engine says that there is no connection, and every request fails at once. If ' +
        'requests fail while this is true, the fault is on our side.',
    }),
  }),
  wait: command(
    'Time passes while the game runs. Move the clock on in steps of 5 seconds or less. After each ' +
      'step the SDK does what is due.',
    { seconds: Type.Integer({ minimum: 1 }) },
  ),
  sleep: command(
    'The device sleeps, and wakes up again. Move the clock on in one step, in which the game does ' +
      'not run. Then the SDK does what is due.',
    { seconds: Type.Integer({ minimum: 1 }) },
  ),
  set_clock: command("The player sets the device's clock. No time passes.", {
    now: Timestamp,
  }),
  activate: command(
    'The player asks for an activation, or for a new one. If the game has started one by itself, ' +
      'there is nothing to do.',
    {},
  ),
  accept_eula: command('The player accepts the licence agreement on the screen.', {}),
  play: command('The player starts to play. If the game does not let them, nothing happens.', {}),
  chapter: command('The player reaches a chapter: the game tells the SDK.', {
    chapter_id: Type.String(),
  }),
  download: command('The player chooses "Download" in the update prompt.', {}),
  send_crash_log: command('The player answers the question about the crash log.', {
    yes: Type.Boolean(),
  }),
  show_badge: command('The game hides the badge for a cutscene, or shows it again.', {
    visible: Type.Boolean(),
  }),
  reduce_flashing: command(
    "The player switches the game's own option for less motion or flashing on, or off. It is off " +
      'at each launch.',
    { on: Type.Boolean() },
  ),
  quit: command(
    'The player quits, also in the middle of play. A game that is not running has nothing to do.',
    {},
  ),
  crash: command('The game dies. The SDK gets no chance to do anything.', {
    log: Type.String({
      description: "What the engine's log of this run holds at the next launch.",
    }),
  }),
  finish: command('The run is over. This one has no answer.', {}),
} as const;

export type CommandName = keyof typeof COMMANDS;
export type CommandFields<Name extends CommandName> = Static<(typeof COMMANDS)[Name]>;
export type Command = {
  [Name in CommandName]: { id: number; do: Name } & CommandFields<Name>;
}[CommandName];

/** What the player sees, and what the game holds. After `quit` and `crash` nobody reads it. */
export const Screen = Type.Object({
  may_play: Type.Boolean({
    description:
      'Whether the player can play on this device now. False under an update they have to install ' +
      'first (Game Licence 6.4).',
  }),
  licence: nullable(
    Type.Object(
      { id: described(Uuid, 'Its `jti`.'), kind: LicenceKind },
      { description: 'The licence token that the game goes by.' },
    ),
  ),
  eula: nullable(described(Eula, 'The licence agreement the player is asked to accept.')),
  activation: nullable(
    Type.Object(
      {
        user_code: Type.String({ description: 'As shown, such as `WDJB-MJHT`.' }),
        verification_uri: Type.String(),
      },
      { description: 'The code and the address, while the player should use them.' },
    ),
  ),
  go_online: Type.Boolean({
    description: 'Whether it asks the player to go online once, because the licence runs out.',
  }),
  licence_over: Type.Boolean({
    description:
      'Whether it says that this licence has ended, or that the device was removed, while the ' +
      'player finishes their session: from the next start on it asks for an activation. It says so ' +
      'in a menu, never during play.',
  }),
  update: nullable(
    Type.Object(
      { version: Version, required: Type.Boolean(), notes: Type.String() },
      {
        description:
          'The update prompt. `required`: the running version is no longer supported, or every ' +
          'player has to update.',
      },
    ),
  ),
  opened: Type.Array(Type.String(), {
    description: "The addresses it opened in the player's browser since the last command.",
  }),
  asks_for_crash_log: Type.Boolean({
    description: 'Whether it asks if it may send the log of the last crash.',
  }),
  badge: nullable(
    Type.Object(
      {
        text: Type.String({ description: 'The whole line, or the same in parts.' }),
        tag: Type.String(),
        flashed: Type.Boolean({ description: 'Whether it has flashed since the last command.' }),
      },
      { description: 'The badge, while it is on the screen.' },
    ),
  ),
});
export type Screen = Static<typeof Screen>;

/** The game under test did not do its part: it is gone, or its answer is none. */
export class GameFailed extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GameFailed';
  }
}

interface Current {
  command: Command;
  resolve: (screen: Screen) => void;
  reject: (error: GameFailed) => void;
}

/** Where the runner leaves its next command, and the game picks it up. */
export class ControlDesk {
  readonly #patienceMs: number;
  #lastId = 0;
  #current: Current | null = null;
  #waiting: ((command: Command) => void) | null = null;
  #arrived: () => void = () => undefined;
  /** Whether the last command was left without an answer, and the game has not come back since. */
  silent = false;

  /** Settles when a game asks for the first time. */
  readonly arrival = new Promise<void>((resolve) => {
    this.#arrived = resolve;
  });

  /** `patienceMs`: how long a game may take for one command, by a real clock. */
  constructor({ patienceMs = 60_000 }: { patienceMs?: number | undefined } = {}) {
    this.#patienceMs = patienceMs;
  }

  /** Has the game carry out a command, and gives what its player sees then. */
  send<Name extends CommandName>(name: Name, fields: CommandFields<Name>): Promise<Screen> {
    if (this.#current) throw new Error(`${this.#current.command.do} has not been answered yet`);
    this.#lastId += 1;
    const command = { id: this.#lastId, do: name, ...fields } as unknown as Command;
    return new Promise<Screen>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#current = null;
        this.silent = true;
        reject(new GameFailed(`It gave no answer to \`${name}\` in ${this.#patienceMs / 1000} s.`));
      }, this.#patienceMs);
      const settled =
        <Value>(settle: (value: Value) => void) =>
        (value: Value) => {
          clearTimeout(timer);
          this.#current = null;
          settle(value);
        };
      this.#current = { command, resolve: settled(resolve), reject: settled(reject) };
      this.#hand();
    });
  }

  /** Tells the game that the run is over. It has no answer to that. */
  finish(): void {
    this.#lastId += 1;
    this.#current = {
      command: { id: this.#lastId, do: 'finish' },
      resolve: () => undefined,
      reject: () => undefined,
    };
    this.#hand();
  }

  /**
   * A game asks for its next command, with its answer to the last one. Whoever asks without an
   * answer to the command that is out gets that one again: it was lost on the way.
   */
  take(answer: unknown): Promise<Command> {
    this.#arrived();
    this.silent = false;
    if (this.#current) read(answer, this.#current);
    return new Promise((resolve) => {
      this.#waiting = resolve;
      this.#hand();
    });
  }

  #hand(): void {
    const give = this.#waiting;
    if (!give || !this.#current) return;
    this.#waiting = null;
    give(this.#current.command);
  }
}

/** Settles the command that this is the answer to. An answer to another one changes nothing. */
function read(answer: unknown, { command, resolve, reject }: Current): void {
  const { id, screen, error } = (answer ?? {}) as {
    id?: unknown;
    screen?: unknown;
    error?: unknown;
  };
  if (id !== command.id) return;
  if (error !== undefined) {
    return reject(new GameFailed(`It could not carry out \`${command.do}\`: ${String(error)}`));
  }
  if (Value.Check(Screen, screen)) return resolve(screen);
  const [problem] = Value.Errors(Screen, screen);
  const field = problem?.instancePath ? `\`screen${problem.instancePath}\`` : '`screen`';
  reject(
    new GameFailed(
      `In its answer to \`${command.do}\`, ${field} ${problem?.message ?? 'is wrong'}`,
    ),
  );
}
