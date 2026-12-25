import { randomUUID } from 'node:crypto';

import type { GameOperationId } from '@sp/api-contract';

import type { Engine } from './engine';
import { Task, type Background, type Request } from './http';
import type { Licence } from './licence';

/**
 * Sends what waits on the device, one request after another. Until a request has its answer, the
 * very same one goes out again, with the same `Idempotency-Key`.
 */
export class Outbox<Id extends GameOperationId> {
  readonly #id: Id;
  readonly #licence: Licence;
  readonly #next: () => Request<Id> | null;
  readonly #settle: (request: Request<Id>, code: string | null) => void;
  readonly #task: Task;
  #request: Request<Id> | null = null;

  constructor({
    id,
    engine,
    background,
    licence,
    next,
    settle,
  }: {
    id: Id;
    engine: Engine;
    background: Background;
    licence: Licence;
    /** The next request there is to send, or null. */
    next: () => Request<Id> | null;
    /** The server has answered this one: with nothing to complain of, or with this error. */
    settle: (request: Request<Id>, code: string | null) => void;
  }) {
    this.#id = id;
    this.#licence = licence;
    this.#next = next;
    this.#settle = settle;
    this.#task = new Task(engine, background);
  }

  update(): void {
    if (!this.#licence.holds || !this.#task.ready) return;
    const next = this.#request ?? this.#next();
    if (!next) return;
    const request = (this.#request ??= { ...next, key: randomUUID() });
    this.#task.attempt(async () => {
      const answer = await this.#licence.send(this.#id, request);
      if (answer.ok || !answer.again) {
        this.#request = null;
        this.#settle(request, answer.ok ? null : answer.code);
      }
      return answer;
    });
  }
}
