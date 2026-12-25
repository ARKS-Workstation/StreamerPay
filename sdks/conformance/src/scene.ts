import type {
  Channel,
  DeviceCodeResponse,
  GameOperationId,
  LicenceKind,
  OperationRequest,
  OperationResponse,
} from '@sp/api-contract';

import type { CommandFields, CommandName, ControlDesk, Screen } from './control';
import { houseRules } from './house-rules';
import { check } from './rules';
import type { TestKey } from './vectors';
import type { Asked, Exchange, Wire } from './wire';
import { GAME, shippedKeys, type World } from './world';

/** A request for one operation, with its body as the contract has it. */
export type Sent<Id extends Asked> = Omit<Exchange, 'body'> & {
  body: Id extends GameOperationId ? OperationRequest<Id>['body'] : unknown;
};

/** When every scenario begins. The TEST vectors are good on the same day, at noon. */
export const START = new Date('2027-03-01T08:00:00Z');

export const MINUTE = 60;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

export interface SceneOptions {
  world: World;
  wire: Wire;
  /** Where the wire is. */
  url: string;
  desk: ControlDesk;
  keys: readonly TestKey[];
}

/** One game with its player, and the world around them: what a scenario is written with. */
export class Scene {
  readonly world: World;
  readonly wire: Wire;
  readonly keys: readonly TestKey[];
  /** What the player saw after the last command. */
  screen: Screen;
  readonly #desk: ControlDesk;
  readonly #url: string;
  readonly #shipped: Pick<CommandFields<'launch'>['config'], 'licence_keys' | 'release_keys'>;
  /** The install IDs of the installs that are gone. */
  readonly #gone = new Set<string>();
  #build: { version: string; channel: Channel };
  #running = false;
  #reconnect: (() => void) | null = null;

  constructor({ world, wire, url, desk, keys }: SceneOptions) {
    this.world = world;
    this.wire = wire;
    this.keys = keys;
    this.screen = DARK;
    this.#desk = desk;
    this.#url = url;
    this.#shipped = {
      licence_keys: shippedKeys(keys, 'licence'),
      release_keys: shippedKeys(keys, 'release'),
    };
    this.#build = BUILD;
  }

  /** Somebody has a new licence of this kind, and starts the game they have just installed. */
  async begin(kind: LicenceKind = 'purchase'): Promise<void> {
    await this.end();
    this.#build = BUILD;
    await this.world.reset({ kind, now: START, files: this.#url });
    await this.#launch({ fresh: true, at_once: false });
  }

  /** The player is done with this install. Now the rules that hold for every request are checked. */
  async end(): Promise<void> {
    if (this.#running) await this.quit();
    for (const install of houseRules(this.wire.exchanges, this.#gone)) this.#gone.add(install);
    this.#clear();
  }

  /** Leaves a scenario that has gone wrong, wherever it was. */
  async leave(): Promise<void> {
    this.#clear();
    if (this.#running) await this.quit().catch(() => undefined);
    this.#clear();
  }

  #clear(): void {
    this.#reconnect = null;
    this.wire.mend();
    this.wire.forget();
  }

  /**
   * The player starts the game again, perhaps another build of it, and a minute goes by: a game may
   * take its time over what can wait. `atOnce` gives the first screen instead. `ahead` is by how many
   * seconds the device's clock is wrong.
   */
  async launch({
    atOnce = false,
    ahead = 0,
    ...build
  }: {
    atOnce?: boolean;
    ahead?: number;
    version?: string;
    channel?: Channel;
  } = {}): Promise<Screen> {
    if (this.#running) await this.quit();
    this.#build = { ...this.#build, ...build };
    await this.#launch({ fresh: false, at_once: atOnce }, ahead);
    return atOnce ? this.screen : this.pass(MINUTE);
  }

  async #launch(how: { fresh: boolean; at_once: boolean }, ahead = 0): Promise<void> {
    this.#running = true;
    await this.do('launch', {
      ...how,
      now: new Date(this.world.now.getTime() + ahead * 1000).toISOString(),
      network: this.#reconnect === null,
      config: {
        ...{ api: this.#url, game: GAME, platform: 'windows', issuer: this.world.issuer },
        ...this.#build,
        ...this.#shipped,
      },
    });
  }

  async do<Name extends CommandName>(name: Name, fields: CommandFields<Name>): Promise<Screen> {
    this.screen = await this.#desk.send(name, fields);
    return this.screen;
  }

  /**
   * The player starts to play, half way through a minute of the clock. A small error in the game's
   * own clock then never moves its play into another minute.
   */
  async play(): Promise<void> {
    const early = (MINUTE + 30 - this.world.now.getUTCSeconds()) % MINUTE;
    if (early > 0) await this.pass(early);
    await this.do('play', {});
  }

  async quit(): Promise<void> {
    await this.#stop('quit', {});
  }

  async crash(log: string): Promise<void> {
    await this.#stop('crash', { log });
  }

  async #stop<Name extends 'quit' | 'crash'>(name: Name, fields: CommandFields<Name>) {
    this.#running = false;
    await this.do(name, fields);
    this.screen = DARK;
  }

  /** Time passes while the game runs, a minute at a time, or less. */
  async pass(seconds: number, step = MINUTE): Promise<Screen> {
    for (let left = seconds; left > 0; left -= step) {
      const next = Math.min(step, left);
      this.#clockOn(next);
      await this.do('wait', { seconds: next });
    }
    return this.screen;
  }

  /**
   * Everything works, and there is enough time to send what waits: the contract has a game wait for
   * up to 5 minutes between two tries, and one thing may have to wait for another.
   */
  async catchUp(): Promise<void> {
    await this.pass(CATCHING_UP);
  }

  /** The device sleeps while the game runs. */
  async sleep(seconds: number): Promise<Screen> {
    this.#clockOn(seconds);
    return this.do('sleep', { seconds });
  }

  /** The game is closed, and stays closed for this long. */
  async away(seconds: number): Promise<void> {
    if (this.#running) await this.quit();
    this.#clockOn(seconds);
  }

  #clockOn(seconds: number): void {
    this.world.now = new Date(this.world.now.getTime() + seconds * 1000);
  }

  /** The device loses its connection. */
  async disconnect(): Promise<void> {
    this.#reconnect = this.wire.break({ kind: 'unreachable' });
    if (this.#running) await this.do('network', { up: false });
  }

  /** And gets it back. */
  async connect(): Promise<void> {
    this.#reconnect?.();
    this.#reconnect = null;
    if (this.#running) await this.do('network', { up: true });
  }

  /** The player asks for an activation and accepts the licence agreement, until the code is shown. */
  async showCode(): Promise<DeviceCodeResponse> {
    await this.do('activate', {});
    if (this.screen.eula) await this.do('accept_eula', {});
    const codes = this.given('createDeviceCode');
    check(codes, 'It asks for no device code when the player wants to activate it.');
    check(
      letters(this.screen.activation?.user_code) === codes.user_code,
      'It does not show the user code once the player has accepted the licence agreement.',
    );
    return codes;
  }

  /** The player activates the game, and the person with the licence approves it. */
  async activate(): Promise<void> {
    const { user_code } = await this.showCode();
    await this.world.approve(user_code);
    for (let tries = 0; tries < 12 && !this.screen.may_play; tries += 1) await this.pass(5);
    check(this.screen.may_play, 'It does not let the player play within a minute of the approval.');
  }

  /** The requests for an operation so far, the first one first. */
  sent<Id extends Asked>(asked: Id): Sent<Id>[] {
    return this.wire.exchanges.filter((exchange) => exchange.asked === asked) as Sent<Id>[];
  }

  /** What the server last answered to one, if it did what was asked. */
  given<Id extends GameOperationId>(asked: Id): OperationResponse<Id> | undefined {
    const answers = this.sent(asked).filter(({ answer }) => answer?.status === 200);
    return answers.at(-1)?.answer?.body as OperationResponse<Id> | undefined;
  }
}

/** The build that is installed first. */
const BUILD = { version: '1.2.0', channel: 'stable' } as const;

export const CATCHING_UP = 30 * MINUTE;

/** What the player sees of a game that is not running. */
const DARK: Screen = {
  ...{ may_play: false, licence: null, eula: null, activation: null, go_online: false },
  licence_over: false,
  ...{ update: null, opened: [], asks_for_crash_log: false, badge: null },
};

/** A user code without the space or hyphen it may be shown with. */
export const letters = (shown: string | undefined): string => (shown ?? '').replace(/[^A-Z]/g, '');

/** The seconds between each request and the next. */
export const gaps = (requests: readonly { at: Date }[]): number[] =>
  requests.slice(1).map(({ at }, i) => (Number(at) - Number(requests[i]?.at)) / 1000);
