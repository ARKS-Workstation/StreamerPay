import {
  GAME_OPERATIONS,
  type GameOperation,
  type GameOperationId,
  type OperationRequest,
  type OperationResponse,
} from '@sp/api-contract';
import { Value } from 'typebox/value';

import type { Engine } from './engine';

export type Answer<Body> =
  | { ok: true; body: Body }
  /**
   * `again`: the server did not get to say yes or no, so the same request may go out again after a
   * while. If not, only the code says what to do.
   */
  | { ok: false; code: string | null; again: boolean; retryAfterSeconds: number };

export type Request<Id extends GameOperationId> = {
  [
    Part in 'params' | 'query' | 'body' as OperationRequest<Id>[Part] extends undefined
      ? never
      : Part
  ]: OperationRequest<Id>[Part];
} & { key?: string; licence?: string };

const TIMEOUT_MS = 10_000;
const AFTER_A_NO = 3600;
const SMALL_STEP_MS = 15_000;

/** Their results hold reasons that may become more, and the game has no use for them. */
const WITH_RESULTS: readonly GameOperationId[] = ['uploadOfflineSessions', 'sendEvents'];

/** Our server, as a game knows it: where it is, and what time it is there. */
export class Server {
  readonly #api: string;
  readonly #engine: Engine;
  /** What the clock showed when the engine's uptime began. */
  #zero: number;
  /**
   * How far our clock was ahead of the device's when the game started, in milliseconds. Null until
   * the server has answered for the first time in this run.
   */
  ahead: number | null = null;

  constructor(api: string, engine: Engine) {
    this.#api = api;
    this.#engine = engine;
    this.#zero = engine.now.getTime() - engine.uptime * 1000;
  }

  /**
   * The time by our clock, or by the device's while we have not answered yet. The player can set
   * that one, so it is read once, at the start. From there on the uptime counts.
   */
  get now(): Date {
    return this.at(this.#engine.uptime);
  }

  /** What time it was at this uptime. */
  at(uptime: number): Date {
    return new Date(this.#zero + uptime * 1000);
  }

  #says(date: string | null): void {
    const step = Date.parse(date ?? '') - this.now.getTime();
    if (Number.isNaN(step)) return;
    // The header has whole seconds, and an answer takes a while. Such small steps are none.
    const wrong = Math.abs(step) >= SMALL_STEP_MS;
    if (wrong) this.#zero += step;
    this.ahead ??= wrong ? step : 0;
  }

  /** Sends one request, and says what came of it. It never throws. */
  async call<Id extends GameOperationId>(
    id: Id,
    request: Request<Id>,
  ): Promise<Answer<OperationResponse<Id>>> {
    const { method, path, response }: GameOperation = GAME_OPERATIONS[id];
    const { params, query, body, key, licence } = request as {
      params?: Record<string, string>;
      query?: Record<string, string | undefined>;
      body?: object;
      key?: string;
      licence?: string;
    };
    const url = new URL(
      path.replace(/\{(\w+)\}/g, (_, name: string) => encodeURIComponent(params?.[name] ?? '')),
      this.#api,
    );
    for (const [name, value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(name, value);
    }
    try {
      const answer = await fetch(url, {
        method,
        headers: {
          ...(body ? { 'content-type': 'application/json' } : {}),
          ...(key ? { 'idempotency-key': key } : {}),
          ...(licence ? { authorization: `Bearer ${licence}` } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      // Whoever stands between us and the server may answer too, with whatever they like.
      const said = (await answer.json()) as { error?: { code?: string }; results?: unknown };
      if (answer.ok) {
        const ours = WITH_RESULTS.includes(id)
          ? Array.isArray(said.results)
          : Value.Check(response, said);
        if (!ours) return NOBODY;
        this.#says(answer.headers.get('date'));
        return { ok: true, body: said as OperationResponse<Id> };
      }
      const code = said.error?.code;
      if (typeof code !== 'string') return NOBODY;
      this.#says(answer.headers.get('date'));
      return {
        ok: false,
        code,
        again: answer.status >= 500 || answer.status === 429 || code === 'idempotency_in_progress',
        retryAfterSeconds: Number(answer.headers.get('retry-after') ?? 0) || 0,
      };
    } catch {
      return NOBODY;
    }
  }
}

/** What a try that got no answer comes to. */
export const NOBODY = { ok: false, code: null, again: true, retryAfterSeconds: 0 } as const;

/** For a task that knows by itself when it is due again. */
export const DONE: Answer<null> = { ok: true, body: null };

/** What happens in the background. The game never waits for it, except when it quits. */
export class Background {
  readonly #running = new Set<Promise<void>>();

  get busy(): boolean {
    return this.#running.size > 0;
  }

  run(work: () => Promise<void>): void {
    const running = work().finally(() => this.#running.delete(running));
    this.#running.add(running);
  }

  async idle(): Promise<void> {
    while (this.busy) await Promise.all(this.#running);
  }
}

/**
 * Something that is done over the net, one try at a time. When a try fails it waits: 2 seconds, then
 * twice as long each time, up to 5 minutes, and never less than `Retry-After`. When the server says
 * no, it does not ask again soon.
 */
export class Task {
  readonly #engine: Engine;
  readonly #background: Background;
  #running = false;
  #failures = 0;
  #notBefore = 0;

  constructor(engine: Engine, background: Background) {
    this.#engine = engine;
    this.#background = background;
  }

  /** Whether it can try now: there is a network, no try is on its way, and the last wait is over. */
  get ready(): boolean {
    const { network, uptime } = this.#engine;
    return network && !this.#running && uptime >= this.#notBefore;
  }

  attempt(work: () => Promise<Answer<unknown>>): void {
    if (!this.ready) return;
    this.#running = true;
    this.#background.run(async () => {
      const answer = await work();
      this.#running = false;
      if (answer.ok) {
        this.#failures = 0;
      } else if (answer.again) {
        this.#failures += 1;
        const wait = Math.min(2 ** this.#failures, 300) * (0.9 + Math.random() / 10);
        this.rest(Math.max(wait, answer.retryAfterSeconds));
      } else {
        this.#failures = 0;
        this.rest(AFTER_A_NO);
      }
    });
  }

  /** No try for so many seconds. */
  rest(seconds: number): void {
    this.#notBefore = this.#engine.uptime + seconds;
  }
}
