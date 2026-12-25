import { createHash, randomUUID } from 'node:crypto';

import { CRASH_LOG_MAX_BYTES } from '@sp/config';

import type { GameConfig } from '../src/control';
import type { Engine } from './engine';
import { NOBODY, Task, type Background, type Request, type Server } from './http';
import type { Licence } from './licence';
import { KEPT_MS } from './playtime';
import type { Store } from './store';

const TIMEOUT_MS = 60_000;
const MINUTE_MS = 60_000;

/** Notices a crash at the next launch, and reports it if the player says yes (plan 8.6). */
export class Crashes {
  readonly #engine: Engine;
  readonly #server: Server;
  readonly #licence: Licence;
  readonly #store: Store;
  readonly #task: Task;

  constructor(
    { game, platform, version }: GameConfig,
    engine: Engine,
    background: Background,
    server: Server,
    licence: Licence,
    store: Store,
  ) {
    this.#engine = engine;
    this.#server = server;
    this.#licence = licence;
    this.#store = store;
    this.#task = new Task(engine, background);
    // Whoever quits takes this mark away. A game can also die while it loads, or on the screen that
    // asks for an activation: "the game does not start" is what its log is for.
    const died = store.queue.run;
    store.queue.run = { version, seen_at: server.now.toISOString() };
    if (died) {
      // The engine writes over its last log at the next launch, so it is copied now.
      const log = engine.lastLog.subarray(-CRASH_LOG_MAX_BYTES);
      engine.save('crash-log', log.toString('base64'));
      const report = {
        ...{ crash_id: randomUUID(), game, install_id: licence.installId, platform },
        ...{ version: died.version, occurred_at: died.seen_at },
        signature_hash: signatureOf(log.toString('utf8')),
      };
      store.queue.crash = { report, agreed: false };
    }
    store.save();
    this.#forgetOld();
  }

  /** The player quits, so this run was no crash. */
  quit(): void {
    this.#store.queue.run = null;
    this.#store.save();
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

  /** A log waits for 30 days, for the answer or for a connection (Privacy Policy 9.3). */
  #forgetOld(): void {
    const { crash } = this.#store.queue;
    const oldest = this.#server.now.getTime() - KEPT_MS;
    if (crash && Date.parse(crash.report.occurred_at) < oldest) this.#forget();
  }

  update(): void {
    const { run } = this.#store.queue;
    const { now } = this.#server;
    if (run && Math.abs(now.getTime() - Date.parse(run.seen_at)) >= MINUTE_MS) {
      run.seen_at = now.toISOString();
      this.#store.save();
    }
    this.#forgetOld();
    const { crash } = this.#store.queue;
    if (!crash?.agreed) return;
    this.#task.attempt(async () => {
      const log = Buffer.from(this.#engine.load('crash-log') ?? '', 'base64');
      const file = { content_length: log.length, content_type: 'text/plain' as const };
      const report: Request<'reportCrash'> = {
        body: { ...crash.report, ...(log.length > 0 ? { log: file } : {}) },
        // A new key gets a new address, and `crash_id` keeps it one crash.
        key: randomUUID(),
      };
      let answer = await this.#licence.send('reportCrash', report);
      // A licence that has ended, or is on hold, is no reason to lose the log. Without the token,
      // the install ID is enough.
      if (!answer.ok && !answer.again && answer.code?.startsWith('licence_')) {
        answer = await this.#server.call('reportCrash', report);
      }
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
