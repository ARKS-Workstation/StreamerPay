import { createHash, randomUUID } from 'node:crypto';

import { CRASH_LOG_MAX_BYTES } from '@sp/config';

import type { GameConfig } from '../src/control';
import type { Engine } from './engine';
import { NOBODY, Task, type Background } from './http';
import type { Licence } from './licence';
import type { Store, StoredSession } from './store';

const TIMEOUT_MS = 60_000;

/** Reports a crash at the next launch, if the player says yes (plan 8.6; Game Licence 9.3). */
export class Crashes {
  readonly #engine: Engine;
  readonly #licence: Licence;
  readonly #store: Store;
  readonly #task: Task;

  constructor(
    { game, platform }: GameConfig,
    engine: Engine,
    background: Background,
    licence: Licence,
    store: Store,
    crashed: StoredSession | null,
  ) {
    this.#engine = engine;
    this.#licence = licence;
    this.#store = store;
    this.#task = new Task(engine, background);
    if (!crashed) return;
    // The engine writes over its last log at the next launch, so it is copied now.
    const log = engine.lastLog.subarray(-CRASH_LOG_MAX_BYTES);
    engine.save('crash-log', log.toString('base64'));
    const report = {
      ...{ crash_id: randomUUID(), game, install_id: licence.installId, platform },
      ...{ version: crashed.version, occurred_at: crashed.seen_at },
      signature_hash: signatureOf(log.toString('utf8')),
    };
    store.queue.crash = { report, agreed: false };
    store.save();
  }

  /** Whether to ask the player for the log. */
  get asks(): boolean {
    return this.#store.queue.crash?.agreed === false;
  }

  answer(yes: boolean): void {
    const { crash } = this.#store.queue;
    if (!crash) return;
    if (!yes) return this.#forget();
    crash.agreed = true;
    this.#store.save();
  }

  #forget(): void {
    this.#store.queue.crash = null;
    this.#store.save();
    this.#engine.save('crash-log', null);
  }

  update(): void {
    const { crash } = this.#store.queue;
    if (!crash?.agreed) return;
    this.#task.attempt(async () => {
      const log = Buffer.from(this.#engine.load('crash-log') ?? '', 'base64');
      const file = { content_length: log.length, content_type: 'text/plain' as const };
      const answer = await this.#licence.send('reportCrash', {
        body: { ...crash.report, ...(log.length > 0 ? { log: file } : {}) },
        // A new key gets a new address, and `crash_id` keeps it one crash.
        key: randomUUID(),
      });
      if (answer.ok && answer.body.upload) {
        const { url, headers } = answer.body.upload;
        if (!(await put(url, headers as Record<string, string>, log))) return NOBODY;
      }
      if (answer.ok || !answer.again) this.#forget();
      return answer;
    });
  }
}

async function put(url: string, headers: Record<string, string>, body: Buffer): Promise<boolean> {
  // `fetch` sets this one itself, from the body.
  const rest = Object.entries(headers).filter(([name]) => name.toLowerCase() !== 'content-length');
  try {
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    const sent = await fetch(url, {
      ...{ method: 'PUT', headers: Object.fromEntries(rest), signal },
      body: new Uint8Array(body),
    });
    return sent.ok;
  } catch {
    return false;
  }
}

/**
 * The same for the same crash on every device: a hash of the line with the error, without paths,
 * addresses and numbers.
 */
export function signatureOf(log: string): string {
  const lines = log.split(/\r?\n/).filter((line) => line.trim() !== '');
  const error = lines.findLast((line) => /exception|error|fatal|assert/i.test(line));
  const line = (error ?? lines.at(-1) ?? '')
    .replace(/(?:[A-Za-z]:[\\/]|\\\\|\/)[^\s:*?"<>|]*/g, '<path>')
    .replace(/0x[0-9a-f]+|\d+/gi, '<number>');
  return createHash('sha256').update(line.trim()).digest('hex');
}
