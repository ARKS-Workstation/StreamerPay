import type { LicenceKind } from '@sp/api-contract';

import type { TestKey } from './vectors';

/**
 * The world around a game: the server and its clock, the storage for files, and the people who use
 * all that. There are two of them, the mock (`mock-world.ts`) and the real API on a test database
 * (`apps/api`), and every scenario runs in both.
 */
export interface World {
  /** The `iss` of the licence tokens it gives. */
  readonly issuer: string;
  /** The server's clock. It moves only when a scenario moves it, and never back. */
  now: Date;

  /**
   * Starts over: one person, with one new licence for the horror game. Nothing is published.
   * Addresses the server gives for files begin with `files`.
   */
  reset(start: { kind: LicenceKind; now: Date; files: string }): Promise<void>;
  /** The server: answers a request that reached it. */
  answer(request: WireRequest): Promise<WireAnswer>;

  /** The person types the user code on the activation page, and chooses "Approve this device". */
  approve(userCode: string): Promise<void>;
  /** Or "That's not me". */
  turnDown(userCode: string): Promise<void>;
  /** The person removes the game's device in their library. */
  removeDevice(): Promise<void>;
  /** The licence ends, as it does after a refund. */
  endLicence(): Promise<void>;
  /** It is back: the bank has sent the refund back to us. */
  restoreLicence(): Promise<void>;
  /** Another version of the licence agreement (EULA) comes into force. */
  changeEula(version: string): Promise<void>;
  /** The company publishes a release for Windows on the stable channel. */
  publish(release: PublishedRelease): Promise<void>;
  /** The streamer whose copy this is sets their badge. */
  setBadge(settings: { enabled: boolean; saleFlash: boolean }): Promise<void>;
  /** Somebody buys a game with that streamer's code. */
  sell(): Promise<void>;

  /** For how many minutes the licence was played, as the server counted them. */
  playedMinutes(): Promise<number>;
  /** The chapters it has heard of, each as often as it counts it. */
  chapters(): Promise<string[]>;
  /** The crashes it has heard of. */
  crashes(): Promise<{ id: string; signatureHash: string }[]>;
}

export interface PublishedRelease {
  version: string;
  manifestSeq: number;
  required?: boolean;
  /** 1.0.0 unless it says something else. */
  minSupported?: string;
  notes?: string;
}

/** A request as it comes over the wire. Header names are in small letters. */
export interface WireRequest {
  method: string;
  /** With its query. */
  path: string;
  headers: Record<string, string>;
  body: Buffer;
}

export interface WireAnswer {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}

/** The game that every scenario is about. */
export const GAME = 'horror';

/** The keys a test build ships with, as `launch` gives them: the current one and the next. */
export const shippedKeys = (keys: readonly TestKey[], purpose: TestKey['purpose']) =>
  keys
    .filter((key) => key.purpose === purpose && key.slot !== 'unknown')
    .map(({ kid, public_pem, jwk }) => ({ kid, public_pem, n: jwk.n ?? '', e: jwk.e ?? '' }));
