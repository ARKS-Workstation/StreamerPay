/** What the client takes from the engine it runs in. */
export interface Engine {
  /** The time by the device's clock. It can be wrong, and the player can set it. */
  readonly now: Date;
  /** Seconds by a clock that only runs forward, whatever the player sets. */
  readonly uptime: number;
  /** Whether the device has a network. If it has one and nobody answers, our servers are down. */
  readonly network: boolean;
  /** The name the operating system gives this device. */
  readonly deviceName: string;
  /** The engine's log of the run before this one. */
  readonly lastLog: Buffer;
  /** Opens an address in the player's browser. */
  openUrl(url: string): void;
  /** What was saved under this name, or null. */
  load(name: StoredName): string | null;
  /** Saves all of it or, if the device dies meanwhile, nothing: what was there before stays. */
  save(name: StoredName, text: string | null): void;
}

/**
 * `licence` holds secrets. It belongs into the storage that the operating system protects, or else
 * into an encrypted file. `queue` is what waits to be sent, and `crash-log` the log of a crash.
 */
export type StoredName = 'licence' | 'queue' | 'crash-log';
