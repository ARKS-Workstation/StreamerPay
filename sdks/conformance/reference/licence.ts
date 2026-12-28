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
import {
  DONE,
  NOBODY,
  Task,
  type Answer,
  type Background,
  type Request,
  type Server,
} from './http';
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
 *
 * It ends when the server says so for good: the copy was refunded or withdrawn, or the device was
 * removed. Nobody is stopped in the middle of play for that. The game says it in a menu, forgets the
 * token on the disk, and asks for an activation once the session is over.
 */
export class Licence {
  readonly #config: GameConfig;
  readonly #engine: Engine;
  readonly #server: Server;
  readonly #trusted: TrustedKeys;
  readonly #playing: () => boolean;
  readonly #ask: Task;
  readonly #poll: Task;
  readonly #renew: Task;

  #installId: string;
  /** What the token says, once its signature is checked. The token may have run out. */
  #claims: LicenceClaims | null;
  #token: string | null;
  /** The key for the next device code, while the player wants one. */
  #wanted: string | null = null;
  #activation: Activation | null = null;
  #renewal: { refresh_token: string; key: string } | null = null;
  /** Whether there is a refresh token that nobody has refused. */
  #renewable: boolean;
  /** Why the server did not take the licence token, though it holds. */
  #doubt: string | null = null;
  /** The server has said that this licence is over. The session that is running may finish. */
  #over = false;
  #serversDown = false;

  constructor(
    config: GameConfig,
    engine: Engine,
    background: Background,
    server: Server,
    /** Whether a session is running. */
    playing: () => boolean,
  ) {
    this.#config = config;
    this.#engine = engine;
    this.#server = server;
    this.#playing = playing;
    this.#trusted = trustedKeys(config.licence_keys);
    this.#ask = new Task(engine, background);
    this.#poll = new Task(engine, background);
    this.#renew = new Task(engine, background);
    const { install_id, licence_token, refresh_token } = readLicence(engine);
    this.#installId = install_id;
    this.#token = licence_token;
    this.#claims = licence_token === null ? null : this.#read(licence_token);
    this.#renewable = refresh_token !== null;
  }

  get installId(): string {
    return this.#installId;
  }

  /** The claims of a licence token of ours for this install, if it holds at this time. */
  #read(token: string, now = new Date(0)): LicenceClaims | null {
    const verdict = verifyLicenceToken(token, {
      trusted: this.#trusted,
      issuer: this.#config.issuer,
      game: this.#config.game,
      installId: this.#installId,
      now,
    });
    return verdict.ok ? verdict.claims : null;
  }

  get claims(): LicenceClaims | null {
    return this.#claims;
  }

  /** Whether to say, in a menu, that the game will ask for an activation when this session is over. */
  get over(): boolean {
    return this.#over;
  }

  get #age(): number {
    return this.#claims ? this.#engine.now.getTime() / 1000 - this.#claims.iat : 0;
  }

  get #left(): number {
    return this.#claims ? this.#claims.exp - this.#engine.now.getTime() / 1000 : 0;
  }

  /** Whether there is a licence token that holds now, and that the server may still take. */
  get holds(): boolean {
    return this.#left > 0 && !this.#over;
  }

  /**
   * One that has run out is enough too, while our servers are down: the player cannot help that
   * (Buyer Terms 10.7).
   */
  get mayPlay(): boolean {
    const down = this.#engine.network && this.#serversDown;
    return this.#left > 0 || (this.#claims !== null && down);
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
    const answer = await this.#server.call(id, { ...request, ...licence });
    if (answer.ok || answer.code === null || !DOUBTS.includes(answer.code)) return answer;
    this.#doubt = answer.code;
    if (!this.#renewable) this.#judge();
    return { ...answer, again: this.#renewable };
  }

  update(): void {
    if (this.#over && !this.#playing()) this.#forget();
    // A renewal can bring back a licence that had ended. Then nobody has to type a code any more.
    if (this.holds) {
      this.#wanted = null;
      this.#activation = null;
    }
    if (this.#activation && this.#engine.uptime >= this.#activation.expiresAt) this.#startAgain();
    if (this.#wanted !== null) this.#getCodes(this.#wanted);
    if (this.#activation && !this.eula) this.#pollFor(this.#activation);
    // Without a licence token there is one try at each start: a refund can fail, and then it is back.
    const due = this.#claims === null || this.#age > DAY || this.#doubt !== null;
    if (this.#renewable && due) this.#renewToken();
  }

  /**
   * There is no next token, and the server does not take this one. If the copy has ended or the
   * device was removed, it is over. Any other no leaves the player their token until it runs out.
   */
  #judge(): void {
    if (this.#doubt === null || !FINAL.includes(this.#doubt) || this.#claims === null) return;
    this.#over = true;
    changeLicence(this.#engine, { licence_token: null });
    if (!this.#playing()) this.#forget();
  }

  /** The session is over, or there was none. */
  #forget(): void {
    this.#over = false;
    this.#doubt = null;
    this.#claims = null;
    this.#token = null;
  }

  /** The codes no longer work, so the player gets new ones. */
  #startAgain(): void {
    this.#activation = null;
    this.activate();
  }

  #getCodes(key: string): void {
    // Another computer goes on with a copy of this install, so this one becomes a device of its own.
    if (readLicence(this.#engine).copied) {
      this.#installId = randomUUID();
      changeLicence(this.#engine, { install_id: this.#installId, copied: false });
    }
    const { game, platform } = this.#config;
    const device_name = this.#engine.deviceName.slice(0, 100);
    const body = { game, install_id: this.installId, platform, device_name };
    this.#ask.attempt(async () => {
      const answer = await this.#server.call('createDeviceCode', { body, key });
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
      const answer = await this.#server.call('exchangeDeviceCode', {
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
      const answer = await this.#server.call('refreshLicence', {
        body: { refresh_token, install_id: this.installId },
        key: this.#renewal.key,
      });
      if (answer.ok ? !this.#take(answer.body) : answer.again) {
        this.#serversDown = true;
        return answer.ok ? NOBODY : answer;
      }
      this.#serversDown = false;
      // If the device's clock is wrong, even a new token looks old. Once an hour is enough.
      this.#renew.rest(HOUR);
      if (answer.ok) {
        this.#doubt = null;
      } else if (answer.code === 'licence_ended') {
        // The refresh token stays where it is, for the next start.
        this.#renewable = false;
        this.#doubt = answer.code;
      } else if (answer.code === 'invalid_grant' || answer.code === 'refresh_token_reused') {
        this.#renewable = false;
        const copied = answer.code === 'refresh_token_reused';
        if (copied) this.#doubt = answer.code;
        changeLicence(this.#engine, { refresh_token: null, ...(copied ? { copied } : {}) });
      } else {
        this.#doubt = null;
      }
      if (!this.#renewable) this.#judge();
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
    this.#doubt = null;
    this.#over = false;
    return true;
  }
}

/** After these the licence token is renewed, once (`GAME_ERRORS`). */
const DOUBTS: readonly string[] = [
  'licence_invalid',
  'licence_expired',
  'licence_revoked',
  'licence_ended',
];

/** Of a licence that has no next token, these say that it is over. */
const FINAL: readonly string[] = ['licence_revoked', 'licence_ended', 'refresh_token_reused'];
