import type { BadgeSettings } from '@sp/api-contract';

import type { Engine } from './engine';
import { Task, type Background } from './http';
import type { Licence } from './licence';
import type { Store } from './store';

/** The badge of a creator copy (plan 9.6, P15). Its words come from the server, all of them. */
export class Badge {
  readonly #licence: Licence;
  readonly #store: Store;
  readonly #settings: Task;
  readonly #sales: Task;
  /** The licence token the settings were read with: a new one means to read them again. */
  #readWith: string | null = null;
  #cursor: string | null = null;
  #visible = true;
  #calm = false;
  #flashes = 0;

  constructor(engine: Engine, background: Background, licence: Licence, store: Store) {
    this.#licence = licence;
    this.#store = store;
    this.#settings = new Task(engine, background);
    this.#sales = new Task(engine, background);
  }

  /** False for a cutscene. */
  show(visible: boolean): void {
    this.#visible = visible;
  }

  /** True while the game's own option for less motion or flashing is on. */
  reduceFlashing(on: boolean): void {
    this.#calm = on;
  }

  /** What to show now, if anything. */
  shown(playing: boolean): BadgeSettings | null {
    const { badge } = this.#store.queue;
    if (this.#licence.claims?.kind !== 'creator' || !badge?.enabled) return null;
    return playing && this.#visible ? badge : null;
  }

  /** Whether it has flashed since the last time somebody asked. */
  takeFlash(): boolean {
    const flashed = this.#flashes > 0;
    this.#flashes = 0;
    return flashed;
  }

  update(playing: boolean): void {
    const { claims, holds } = this.#licence;
    if (claims?.kind !== 'creator' || !holds) return;
    if (this.#readWith !== claims.jti) {
      this.#settings.attempt(async () => {
        const answer = await this.#licence.send('getCreatorBadge', {});
        if (answer.ok) {
          this.#readWith = claims.jti;
          this.#store.queue.badge = answer.body;
          this.#store.save();
        } else if (!answer.again && answer.code !== 'licence_suspended') {
          // The streamer has left, and their badge goes with that (Creator Terms 30.3).
          this.#store.queue.badge = null;
          this.#store.save();
        }
        return answer;
      });
    }
    if (this.#calm || !this.shown(playing)?.sale_flash) return;
    this.#sales.attempt(async () => {
      const query = this.#cursor === null ? {} : { since: this.#cursor };
      const answer = await this.#licence.send('getCreatorBadgeEvents', { query });
      if (answer.ok) {
        this.#cursor = answer.body.cursor;
        if (answer.body.events.length > 0) this.#flashes += 1;
        this.#sales.rest(answer.body.interval);
      }
      return answer;
    });
  }
}
