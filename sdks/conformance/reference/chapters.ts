import { randomUUID } from 'node:crypto';

import type { Engine } from './engine';
import type { Background } from './http';
import type { Licence } from './licence';
import { Outbox } from './outbox';
import { KEPT_MS } from './playtime';
import type { Store } from './store';

const EVENTS_AT_ONCE = 500;

/** Tells the server which chapters a streamer has reached. Only a creator copy does. */
export class Chapters {
  readonly #engine: Engine;
  readonly #licence: Licence;
  readonly #store: Store;
  readonly #outbox: Outbox<'sendEvents'>;

  constructor(engine: Engine, background: Background, licence: Licence, store: Store) {
    this.#engine = engine;
    this.#licence = licence;
    this.#store = store;
    this.#outbox = new Outbox({
      ...{ id: 'sendEvents', engine, background, licence },
      next: () => {
        const oldest = engine.now.getTime() - KEPT_MS;
        const events = store.queue.events
          .filter(({ occurred_at }) => Date.parse(occurred_at) >= oldest)
          .slice(0, EVENTS_AT_ONCE);
        return events.length > 0 ? { body: { events } } : null;
      },
      settle: ({ body }, code) => {
        // Any other error is about the licence, and says nothing about them.
        if (code !== null && code !== 'invalid_request' && code !== 'wrong_licence_kind') return;
        const sent = new Set(body.events.map(({ event_id }) => event_id));
        store.queue.events = store.queue.events.filter(({ event_id }) => !sent.has(event_id));
        store.save();
      },
    });
  }

  reach(chapter_id: string): void {
    if (this.#licence.claims?.kind !== 'creator') return;
    const occurred_at = this.#engine.now.toISOString();
    this.#store.queue.events.push({
      ...{ event_id: randomUUID(), type: 'chapter', chapter_id, occurred_at },
    });
    this.#store.save();
  }

  update(): void {
    this.#outbox.update();
  }
}
