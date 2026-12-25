import type { GameConfig, Screen } from '../src/control';
import { Badge } from './badge';
import { Chapters } from './chapters';
import { Crashes } from './crashes';
import type { Engine } from './engine';
import { Background, Server } from './http';
import { Licence } from './licence';
import { Playtime } from './playtime';
import { Store } from './store';
import { Updates } from './updates';

/**
 * The reference client (plan 8.6): what each engine's SDK does, without an engine. A game makes one
 * when it starts and calls `update` in every frame. Nothing here makes the game wait: requests run
 * in the background, and what they bring shows in `screen`.
 */
export class GameClient {
  readonly #background = new Background();
  readonly #licence: Licence;
  readonly #updates: Updates;
  readonly #playtime: Playtime;
  readonly #chapters: Chapters;
  readonly #crashes: Crashes;
  readonly #badge: Badge;

  constructor(config: GameConfig, engine: Engine) {
    const background = this.#background;
    const store = new Store(engine);
    const server = new Server(config.api, engine);
    const playing = () => this.#playtime.playing;
    const licence = new Licence(config, engine, background, server, playing);
    this.#licence = licence;
    this.#updates = new Updates(config, engine, background, licence, store);
    this.#playtime = new Playtime(config, engine, background, server, licence, store);
    this.#crashes = new Crashes(config, engine, background, server, licence, store);
    this.#chapters = new Chapters(engine, background, licence, store);
    this.#badge = new Badge(engine, background, licence, store);
  }

  update(): void {
    this.#licence.update();
    this.#updates.update();
    this.#playtime.update();
    this.#chapters.update();
    this.#crashes.update();
    this.#badge.update(this.#playtime.playing);
  }

  /** Whether a request is on its way. */
  get busy(): boolean {
    return this.#background.busy;
  }

  /** Settles when none is. */
  idle(): Promise<void> {
    return this.#background.idle();
  }

  get mayPlay(): boolean {
    return this.#licence.mayPlay && !this.#updates.offer?.required;
  }

  activate(): void {
    this.#licence.activate();
  }

  acceptEula(): void {
    this.#licence.acceptEula();
  }

  play(): void {
    if (this.mayPlay) this.#playtime.play();
  }

  chapter(id: string): void {
    this.#chapters.reach(id);
  }

  download(): void {
    this.#updates.download();
  }

  sendCrashLog(yes: boolean): void {
    this.#crashes.answer(yes);
  }

  showBadge(visible: boolean): void {
    this.#badge.show(visible);
  }

  reduceFlashing(on: boolean): void {
    this.#badge.reduceFlashing(on);
  }

  /** The player quits. A game gives `idle` a second or two after this, and then it is gone. */
  quit(): void {
    this.#playtime.stop();
    this.#crashes.quit();
  }

  /** What the player sees. */
  screen(): Omit<Screen, 'opened'> {
    const { claims, eula, userCode, goOnline, over } = this.#licence;
    const badge = this.#badge.shown(this.#playtime.playing);
    return {
      may_play: this.mayPlay,
      licence: claims && { id: claims.jti, kind: claims.kind },
      eula,
      activation: userCode,
      go_online: goOnline,
      licence_over: over,
      update: this.#updates.offer,
      asks_for_crash_log: this.#crashes.asks,
      badge: badge && { text: badge.text, tag: badge.tag, flashed: this.#badge.takeFlash() },
    };
  }
}
