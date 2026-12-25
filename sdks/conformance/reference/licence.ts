import { createPublicKey, randomUUID } from 'node:crypto';

import type {
  DeviceCodeResponse,
  Eula,
  GameOperationId,
  LicenceClaims,
  OperationResponse,
  TokenResponse,
} from '@sp/api-contract';
import { TrustedKeys } from '@sp/domain';
import { verifyLicenceToken } from '@sp/domain/game';

import type { GameConfig } from '../src/control';
import type { Engine } from './engine';
import { call, NOBODY, Task, type Answer, type Background, type Request } from './http';
import { changeLicence, readLicence } from './store';

/** The public keys that a build ships with. */
export const trustedKeys = (keys: GameConfig['licence_keys']): TrustedKeys =>
  new TrustedKeys(
    keys.map(({ kid, n, e }) => ({
      kid,
      publicKey: createPublicKey({ key: { kty: 'RSA', n, e }, format: 'jwk' }),
    })),
  );

const HOUR = 3600;
const DAY = 24 * HOUR;
/** From here on, a player without a connection is asked to go online once. */
const NEAR_THE_END = 3 * DAY;
/** The longest wait between two polls when nobody answers them. */
const LONGEST_POLL_WAIT = 60;

interface Activation {
  codes: DeviceCodeResponse;
  /** One for every poll: if the answer with the tokens gets lost, the next poll gets it again. */
  key: string;
  /** By the engine's uptime. */
  expiresAt: number;
  interval: number;
  failures: number;
}

/**
 * The licence of this install (plan 8.3): activating it, checking its token, and renewing that in
 * the background. A token that holds is all it takes to play, so no server is asked for that.
 */
export class Licence {
  readonly installId: string;
  readonly #config: GameConfig;
  readonly #engine: Engine;
  readonly #trusted: TrustedKeys;
  readonly #ask: Task;
  readonly #poll: Task;
  readonly #renew: Task;

  /** What the token says, once its signature is checked. The token may have run out. */
  #claims: LicenceClaims | null;
  #token: string | null;
  /** The key for the next device code, while the player wants one. */
  #wanted: string | null = null;
  #activation: Activation | null = null;
  #renewal: { refresh_token: string; key: string } | null = null;
  /** Whether there is a refresh token that nobody has refused. */
  #renewable: boolean;
  /** The server did not take the licence token, though it holds. */
  #doubted = false;
  #serversDown = false;

  constructor(config: GameConfig, engine: Engine, background: Background) {
    this.#config = config;
    this.#engine = engine;
    this.#trusted = trustedKeys(config.licence_keys);
    this.#ask = new Task(engine, background);
    this.#poll = new Task(engine, background);
    this.#renew = new Task(engine, background);
    const { install_id, licence_token, refresh_token } = readLicence(engine);
    this.installId = install_id;
    this.#token = licence_token;
    this.#claims = licence_token === null ? null : this.#read(licence_token);
    this.#renewable = refresh_token !== null;
  }

  /** The claims of a licence token of ours for this install, if it holds at this time. */
  #read(token: string, now = new Date(0)): LicenceClaims | null {
    const verdict = verifyLicenceToken(token, {
      trusted: this.#trusted,
      issuer: this.#config.issuer,
      game: this.#config.game,
      installId: this.installId,
      now,
    });
    return verdict.ok ? verdict.claims : null;
  }

  get claims(): LicenceClaims | null {
    return this.#claims;
  }

  get #age(): number {
    return this.#claims ? this.#engine.now.getTime() / 1000 - this.#claims.iat : 0;
  }

  get #left(): number {
    return this.#claims ? this.#claims.exp - this.#engine.now.getTime() / 1000 : 0;
  }

  /** Whether there is a licence token that holds now. */
  get holds(): boolean {
    return this.#left > 0;
  }

  /**
   * One that has run out is enough too, while our servers are down: the player cannot help that
   * (Buyer Terms 10.7).
   */
  get mayPlay(): boolean {
    return this.holds || (this.#claims !== null && this.#engine.network && this.#serversDown);
  }

  get goOnline(): boolean {
    return this.#claims !== null && !this.#engine.network && this.#left < NEAR_THE_END;
  }

  /** The licence agreement to accept before the user code is shown. */
  get eula(): Eula | null {
    const eula = this.#activation?.codes.eula;
    return eula && readLicence(this.#engine).eula !== eula.version ? eula : null;
  }

  /** What to type on the activation page, in two groups of four, and where that page is. */
  get userCode(): { user_code: string; verification_uri: string } | null {
    if (!this.#activation || this.eula) return null;
    const { user_code, verification_uri } = this.#activation.codes;
    return { user_code: `${user_code.slice(0, 4)}-${user_code.slice(4)}`, verification_uri };
  }

  /** The player wants to activate the game. */
  activate(): void {
    if (!this.#activation) this.#wanted ??= randomUUID();
  }

  acceptEula(): void {
    const { eula } = this;
    if (eula) changeLicence(this.#engine, { eula: eula.version });
  }

  /**
   * Sends a request with the licence token, if there is one that holds. When the server does not
   * take it, the same request may go out again, with the next token.
   */
  async send<Id extends GameOperationId>(
    id: Id,
    request: Request<Id>,
  ): Promise<Answer<OperationResponse<Id>>> {
    const licence = this.holds ? { licence: this.#token ?? '' } : {};
    const answer = await call(this.#config.api, id, { ...request, ...licence });
    if (answer.ok || answer.code === null || !DOUBTS.includes(answer.code)) return answer;
    this.#doubted = true;
    return { ...answer, again: this.#renewable };
  }

  update(): void {
    if (this.#activation && this.#engine.uptime >= this.#activation.expiresAt) this.#startAgain();
    if (this.#wanted !== null) this.#getCodes(this.#wanted);
    if (this.#activation && !this.eula) this.#pollFor(this.#activation);
    if (this.#renewable && (this.#age > DAY || this.#doubted)) this.#renewToken();
  }

  /** The codes no longer work, so the player gets new ones. */
  #startAgain(): void {
    this.#activation = null;
    this.activate();
  }

  #getCodes(key: string): void {
    const { api, game, platform } = this.#config;
    const device_name = this.#engine.deviceName.slice(0, 100);
    const body = { game, install_id: this.installId, platform, device_name };
    this.#ask.attempt(async () => {
      const answer = await call(api, 'createDeviceCode', { body, key });
      if (answer.ok) {
        const { interval, expires_in } = answer.body;
        const expiresAt = this.#engine.uptime + expires_in;
        this.#activation = {
          ...{ codes: answer.body, key: randomUUID(), expiresAt, interval, failures: 0 },
        };
        this.#poll.rest(interval);
      }
      if (answer.ok || !answer.again) this.#wanted = null;
      return answer;
    });
  }

  #pollFor(activation: Activation): void {
    const { codes, key } = activation;
    this.#poll.attempt(async () => {
      const answer = await call(this.#config.api, 'exchangeDeviceCode', {
        body: {
          device_code: codes.device_code,
          install_id: this.installId,
          eula_version: codes.eula.version,
        },
        key,
      });
      let wait = 0;
      if (answer.ok) {
        this.#take(answer.body);
        this.#activation = null;
      } else if (answer.again) {
        activation.failures += 1;
        const longer = activation.interval * 2 ** activation.failures;
        wait = Math.max(answer.retryAfterSeconds, Math.min(longer, LONGEST_POLL_WAIT));
      } else if (answer.code === 'authorization_pending') {
        activation.failures = 0;
      } else if (answer.code === 'slow_down') {
        activation.interval += 5;
        wait = answer.retryAfterSeconds;
      } else if (answer.code === 'expired_token' || answer.code === 'eula_outdated') {
        this.#startAgain();
      } else {
        this.#activation = null;
      }
      this.#poll.rest(Math.max(wait, activation.interval));
      return DONE;
    });
  }

  #renewToken(): void {
    this.#renew.attempt(async () => {
      const { refresh_token } = readLicence(this.#engine);
      if (refresh_token === null) {
        this.#renewable = false;
        return DONE;
      }
      if (this.#renewal?.refresh_token !== refresh_token) {
        this.#renewal = { refresh_token, key: randomUUID() };
      }
      const answer = await call(this.#config.api, 'refreshLicence', {
        body: { refresh_token, install_id: this.installId },
        key: this.#renewal.key,
      });
      if (answer.ok ? !this.#take(answer.body) : answer.again) {
        this.#serversDown = true;
        return answer.ok ? NOBODY : answer;
      }
      this.#serversDown = false;
      this.#doubted = false;
      // If the device's clock is wrong, even a new token looks old. Once an hour is enough.
      this.#renew.rest(HOUR);
      if (!answer.ok && (answer.code === 'invalid_grant' || answer.code === 'licence_ended')) {
        // There are no more tokens for it. The one it has holds until it runs out.
        this.#renewable = false;
        changeLicence(this.#engine, { refresh_token: null });
      }
      return DONE;
    });
  }

  /** Stores what the server gave, if the licence token is good. If not, it keeps none of it. */
  #take({ licence_token, refresh_token }: TokenResponse): boolean {
    const claims = this.#read(licence_token, this.#engine.now);
    if (!claims) return false;
    changeLicence(this.#engine, { licence_token, refresh_token });
    this.#claims = claims;
    this.#token = licence_token;
    this.#renewable = true;
    this.#renewal = null;
    return true;
  }
}

/** After these the licence token is renewed, once (`GAME_ERRORS`). */
const DOUBTS: readonly string[] = ['licence_invalid', 'licence_expired', 'licence_revoked'];

/** For a task that knows by itself when it is due again. */
const DONE: Answer<null> = { ok: true, body: null };
