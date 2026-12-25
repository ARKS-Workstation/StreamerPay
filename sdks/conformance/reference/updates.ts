import { randomUUID } from 'node:crypto';

import type { Channel, ReleaseManifest } from '@sp/api-contract';
import type { TrustedKeys } from '@sp/domain';
import { acceptManifest, compareVersions } from '@sp/domain/game';

import type { GameConfig } from '../src/control';
import type { Engine } from './engine';
import { DONE, Task, type Background } from './http';
import { trustedKeys, type Licence } from './licence';
import type { Store } from './store';

const CHECK_EVERY = 6 * 3600;

/** Looks for another version (plan 8.4). Whatever goes wrong here, the running one stays. */
export class Updates {
  readonly #config: GameConfig;
  readonly #engine: Engine;
  readonly #background: Background;
  readonly #licence: Licence;
  readonly #store: Store;
  readonly #trusted: TrustedKeys;
  readonly #check: Task;
  #latest: ReleaseManifest | null = null;
  /** The licence token under which the server did not let this build follow its own channel. */
  #turnedAway: string | null = null;

  constructor(
    config: GameConfig,
    engine: Engine,
    background: Background,
    licence: Licence,
    store: Store,
  ) {
    this.#config = config;
    this.#engine = engine;
    this.#background = background;
    this.#licence = licence;
    this.#store = store;
    this.#trusted = trustedKeys(config.release_keys);
    this.#check = new Task(engine, background);
  }

  /**
   * The channel to ask for: the build's own, for as long as its licence may follow that. The build of
   * a playtest that is over, or of an early release that somebody no longer wants, goes on with
   * `stable`. Otherwise no update would reach it any more.
   */
  get #channel(): Channel {
    const { channel } = this.#config;
    const { claims } = this.#licence;
    const over = channel === 'playtest' && claims?.kind !== 'playtest';
    return over || (claims && this.#turnedAway === claims.jti) ? 'stable' : channel;
  }

  /** The version to offer, if it is not the running one. It can be older: that is a rollback. */
  get offer(): { version: string; required: boolean; notes: string } | null {
    if (!this.#latest || this.#latest.version === this.#config.version) return null;
    const { channel, version, required, min_supported, notes } = this.#latest;
    // Another channel has not come as far as this build yet. That is no reason to go back.
    const newer = compareVersions(version, this.#config.version) > 0;
    if (channel !== this.#config.channel && !newer) return null;
    const unsupported = compareVersions(this.#config.version, min_supported) < 0;
    return { version, required: required || unsupported, notes };
  }

  update(): void {
    if (!this.#licence.holds) return;
    const { game, platform, version } = this.#config;
    this.#check.attempt(async () => {
      const channel = this.#channel;
      const answer = await this.#licence.send('getManifest', {
        params: { game },
        query: { platform, channel, version },
      });
      if (answer.ok) {
        const { queue } = this.#store;
        const verdict = acceptManifest(answer.body, {
          trusted: this.#trusted,
          target: { game, platform, channel },
          now: this.#engine.now,
          lastSeq: queue.manifest_seq[channel] ?? null,
        });
        if (verdict.ok) {
          this.#latest = verdict.manifest;
          queue.manifest_seq[channel] = verdict.manifest.manifest_seq;
          this.#store.save();
        }
        this.#check.rest(CHECK_EVERY);
      } else if (answer.code === 'wrong_licence_kind' && channel !== 'stable') {
        this.#turnedAway = this.#licence.claims?.jti ?? null;
        return DONE;
      }
      return answer;
    });
  }

  /** The player chose "Download". The browser gets the file, and the system checks it there. */
  download(): void {
    const { offer } = this;
    if (!offer || !this.#latest || !this.#licence.holds) return;
    const { channel } = this.#latest;
    const { api, game, platform } = this.#config;
    this.#background.run(async () => {
      const answer = await this.#licence.send('createDownload', {
        params: { game },
        body: { platform, channel, version: offer.version },
        key: randomUUID(),
      });
      // An address of another kind could start a program on the device.
      if (answer.ok && URL.parse(answer.body.url)?.protocol === new URL(api).protocol) {
        this.#engine.openUrl(answer.body.url);
      }
      // Another release has taken its place.
      if (!answer.ok && answer.code === 'release_not_found') this.#check.rest(0);
    });
  }
}
