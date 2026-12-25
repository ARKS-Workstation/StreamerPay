import { randomUUID } from 'node:crypto';

import type {
  BadgeSettings,
  CrashReportRequest,
  GameEvent,
  PlayedInterval,
} from '@sp/api-contract';

import type { Engine } from './engine';

/** A session that the server does not know all about yet. */
export interface StoredSession {
  session_id: string;
  version: string;
  started_at: string;
  /** Null while it runs, and for ever if the game crashed. */
  ended_at: string | null;
  running: boolean;
  /** Whether the server has heard of it. */
  known: boolean;
  /** Time that no heartbeat has counted. */
  played: PlayedInterval[];
}

/** A crash whose log the player has not refused, and that is not sent yet. */
export interface StoredCrash {
  report: Omit<CrashReportRequest, 'log'>;
  /** Whether the player has said yes. Nothing is sent before that. */
  agreed: boolean;
}

/** A run of the game, for as long as it goes on. One that is still there at the next start died. */
export interface StoredRun {
  version: string;
  /** When it was last known to run. */
  seen_at: string;
}

/** What waits on the device to be sent, and what the game has to remember. */
export interface Queue {
  run: StoredRun | null;
  sessions: StoredSession[];
  events: GameEvent[];
  crash: StoredCrash | null;
  /** The highest `manifest_seq` accepted so far, for each channel. */
  manifest_seq: Partial<Record<string, number>>;
  /** The last answer about the badge, for when there is no connection. */
  badge: BadgeSettings | null;
}

export class Store {
  readonly #engine: Engine;
  readonly queue: Queue;

  constructor(engine: Engine) {
    this.#engine = engine;
    const saved = engine.load('queue');
    this.queue = saved
      ? (JSON.parse(saved) as Queue)
      : { run: null, sessions: [], events: [], crash: null, manifest_seq: {}, badge: null };
  }

  save(): void {
    this.#engine.save('queue', JSON.stringify(this.queue));
  }
}

export interface LicenceFile {
  /** Random, and made once for each install: never from anything about the device. */
  install_id: string;
  /** The version of the licence agreement that the player has accepted on this install. */
  eula: string | null;
  licence_token: string | null;
  refresh_token: string | null;
  /** Another computer has a copy of this install, so the next activation takes a new install ID. */
  copied: boolean;
}

/** Read anew each time: another window of the game may have renewed the licence. */
export function readLicence(engine: Engine): LicenceFile {
  const saved = engine.load('licence');
  if (saved) return JSON.parse(saved) as LicenceFile;
  const file = {
    ...{ install_id: randomUUID(), eula: null, licence_token: null, refresh_token: null },
    copied: false,
  };
  engine.save('licence', JSON.stringify(file));
  return file;
}

export function changeLicence(engine: Engine, change: Partial<LicenceFile>): void {
  engine.save('licence', JSON.stringify({ ...readLicence(engine), ...change }));
}
