import type { Command, Screen } from '../src/control';
import { GameClient } from './client';
import type { Engine, StoredName } from './engine';

/** A device with a clock that somebody else moves. */
class Device implements Engine {
  now = new Date(0);
  uptime = 0;
  network = true;
  readonly deviceName = 'Reference device';
  lastLog: Buffer = Buffer.alloc(0);
  readonly opened: string[] = [];
  readonly #files = new Map<StoredName, string>();

  pass(seconds: number): void {
    this.now = new Date(this.now.getTime() + seconds * 1000);
    this.uptime += seconds;
  }

  openUrl(url: string): void {
    this.opened.push(url);
  }

  load(name: StoredName): string | null {
    return this.#files.get(name) ?? null;
  }

  save(name: StoredName, text: string | null): void {
    if (text === null) this.#files.delete(name);
    else this.#files.set(name, text);
  }

  /** The game was uninstalled, and installed again. */
  wipe(): void {
    this.#files.clear();
    this.lastLog = Buffer.alloc(0);
  }
}

const FRAME = 5;

/**
 * The sample project of the reference client: a game without a picture. It picks up its commands
 * at the runner and carries them out (`src/control.ts`), until it is told that the run is over.
 */
export async function playSample(
  runner: string,
  Client: typeof GameClient = GameClient,
): Promise<void> {
  const device = new Device();
  let game: GameClient | null = null;
  let answer: object = {};
  for (;;) {
    const command = await ask(runner, answer);
    if (command.do === 'finish') return;
    try {
      game = await carryOut(command, device, game, Client);
      answer = { id: command.id, screen: { ...(game?.screen() ?? DARK), opened: device.opened } };
    } catch (error) {
      answer = { id: command.id, error: String(error) };
    }
    answer = structuredClone(answer);
    device.opened.length = 0;
  }
}

async function ask(runner: string, answer: object): Promise<Command> {
  const response = await fetch(`${runner}/control`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(answer),
  });
  return (await response.json()) as Command;
}

/** Gives the game that runs afterwards, if one does. */
async function carryOut(
  command: Command,
  device: Device,
  running: GameClient | null,
  Client: typeof GameClient,
): Promise<GameClient | null> {
  if (command.do === 'launch') {
    if (command.fresh) device.wipe();
    device.now = new Date(command.now);
    device.network = command.network;
    const game = new Client(command.config, device);
    game.update();
    if (!command.at_once) await settle(game);
    return game;
  }
  const game = running;
  if (!game) return null;
  switch (command.do) {
    case 'crash':
      device.lastLog = Buffer.from(command.log);
      return null;
    case 'quit':
      game.quit();
      await game.idle();
      return null;
    case 'network':
      device.network = command.up;
      break;
    case 'wait':
      for (let left = command.seconds; left > 0; left -= FRAME) {
        device.pass(Math.min(FRAME, left));
        await settle(game);
      }
      break;
    case 'sleep':
      device.pass(command.seconds);
      break;
    case 'set_clock':
      device.now = new Date(command.now);
      break;
    case 'activate':
      game.activate();
      break;
    case 'accept_eula':
      game.acceptEula();
      break;
    case 'play':
      game.play();
      break;
    case 'chapter':
      game.chapter(command.chapter_id);
      break;
    case 'download':
      game.download();
      break;
    case 'send_crash_log':
      game.sendCrashLog(command.yes);
      break;
    case 'show_badge':
      game.showBadge(command.visible);
      break;
    case 'reduce_flashing':
      game.reduceFlashing(command.on);
      break;
  }
  await settle(game);
  return game;
}

/** Runs frames until there is nothing left to do at this time. */
async function settle(game: GameClient): Promise<void> {
  game.update();
  while (game.busy) {
    await game.idle();
    game.update();
  }
}

/** What there is to see of a game that is not running. */
const DARK: Omit<Screen, 'opened'> = {
  ...{ may_play: false, licence: null, eula: null, activation: null, go_online: false },
  licence_over: false,
  ...{ update: null, asks_for_crash_log: false, badge: null },
};
