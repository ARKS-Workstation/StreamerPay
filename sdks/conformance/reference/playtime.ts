import { randomUUID } from 'node:crypto';

import type { OfflineSession } from '@sp/api-contract';

import type { GameConfig } from '../src/control';
import type { Engine } from './engine';
import type { Background, Server } from './http';
import type { Licence } from './licence';
import { Outbox } from './outbox';
import type { Store, StoredSession } from './store';

const MINUTE = 60;
/** What waits longer than this is dropped (plan 8.3). */
export const KEPT_MS = 30 * 24 * 3600 * 1000;
/** The most that one request may hold. */
const SESSIONS_AT_ONCE = 100;
const INTERVALS_AT_ONCE = 500;

/**
 * Counts play (plan 8.5). Each minute goes to the server as a heartbeat. One that does not get
 * there is written down on the device, and is sent when the server can be reached.
 */
export class Playtime {
  readonly #config: GameConfig;
  readonly #engine: Engine;
  readonly #server: Server;
  readonly #background: Background;
  readonly #licence: Licence;
  readonly #store: Store;
  readonly #offline: Outbox<'uploadOfflineSessions'>;
  readonly #ends: Outbox<'endSession'>;
  /**
   * Of this run, and written down by the device's clock. They wait until we know how wrong it is:
   * heartbeats count by our clock, and the same minute must not count at two times.
   */
  readonly #guessed = new Set<StoredSession>();
  #session: StoredSession | null = null;
  #seq = 0;
  /** By the engine's uptime: when the running minute began, and when the game last ran. */
  #minuteFrom = 0;
  #lastSeen = 0;

  constructor(
    config: GameConfig,
    engine: Engine,
    background: Background,
    server: Server,
    licence: Licence,
    store: Store,
  ) {
    this.#config = config;
    this.#engine = engine;
    this.#background = background;
    this.#server = server;
    this.#licence = licence;
    this.#store = store;
    // The last run died with it.
    for (const session of store.queue.sessions) session.running = false;
    const shared = { engine, background, licence };
    this.#offline = new Outbox({
      ...{ id: 'uploadOfflineSessions', ...shared },
      next: () => this.#batch(),
      settle: ({ body }, code) => {
        // The server will say the same of the same request, so it is lost.
        if (code === null || code === 'invalid_request') this.#forget(body.sessions);
      },
    });
    this.#ends = new Outbox({
      ...{ id: 'endSession', ...shared },
      next: () => {
        const ended = store.queue.sessions.find((one) => one.known && isDone(one));
        if (!ended?.ended_at) return null;
        return { params: { id: ended.session_id }, body: { client_time: ended.ended_at } };
      },
      settle: ({ params }) => {
        this.#drop(({ session_id }) => session_id === params.id);
      },
    });
  }

  get playing(): boolean {
    return this.#session !== null;
  }

  play(): void {
    if (!this.#session) this.#start(this.#engine.uptime);
  }

  #start(uptime: number): void {
    const started_at = this.#server.at(uptime).toISOString();
    const session: StoredSession = {
      ...{ session_id: randomUUID(), version: this.#config.version, started_at },
      ...{ ended_at: null, running: true, known: false, played: [] },
    };
    this.#session = session;
    if (this.#server.ahead === null) this.#guessed.add(session);
    this.#seq = 0;
    this.#minuteFrom = this.#engine.uptime;
    this.#store.queue.sessions.push(session);
    this.#store.save();
    if (!this.#engine.network || !this.#licence.holds) return;
    const { session_id, version } = session;
    const body = { session_id, version, platform: this.#config.platform, started_at };
    this.#background.run(async () => {
      const answer = await this.#licence.send('startSession', { body, key: randomUUID() });
      // If it is not known, its minutes are written down, and their batch makes it known.
      if (answer.ok) session.known = true;
    });
  }

  /** The player stops. What there is to send about it goes out at once, if it can. */
  stop(): void {
    const session = this.#session;
    if (!session) return;
    this.#correct();
    session.ended_at = this.#server.now.toISOString();
    session.running = false;
    this.#session = null;
    this.#store.save();
    this.update();
  }

  /** The server has told us the time, so what was written down before that moves to where it was. */
  #correct(): void {
    const { ahead } = this.#server;
    if (ahead === null || this.#guessed.size === 0) return;
    const right = (time: string) => new Date(Date.parse(time) + ahead).toISOString();
    for (const session of this.#guessed) {
      session.started_at = right(session.started_at);
      session.ended_at &&= right(session.ended_at);
      session.played = session.played.map(({ from, to }) => ({ from: right(from), to: right(to) }));
    }
    this.#guessed.clear();
    this.#store.save();
  }

  /**
   * Play waits for 30 days, with a connection or without one (Privacy Policy 9.3). The device's clock
   * can be far ahead, so where the server can say what time it is, it has a moment to do so.
   */
  #forgetOld(): void {
    if (this.#server.ahead === null && this.#engine.network) return;
    const oldest = this.#server.now.getTime() - KEPT_MS;
    let forgot = false;
    for (const session of this.#store.queue.sessions) {
      const left = session.played.filter(({ from }) => Date.parse(from) >= oldest);
      forgot ||= left.length < session.played.length;
      session.played = left;
    }
    if (forgot) this.#store.save();
  }

  update(): void {
    this.#correct();
    this.#forgetOld();
    const { uptime } = this.#engine;
    if (this.#session) {
      // Nothing ran for a while, so the device was asleep. Nobody played in that time.
      if (uptime - this.#lastSeen > MINUTE) this.#minuteFrom = uptime;
      if (uptime - this.#minuteFrom >= MINUTE) {
        this.#minuteFrom += MINUTE;
        this.#minuteIsOver(this.#session, this.#minuteFrom);
      }
    }
    this.#lastSeen = uptime;
    // Less than a minute, and the server never heard of it.
    this.#drop((one) => !one.running && one.played.length === 0 && !(one.known && one.ended_at));
    this.#offline.update();
    this.#ends.update();
  }

  /** It ended at this uptime, and was a minute long by the same clock. */
  #minuteIsOver(session: StoredSession, end: number): void {
    if (!session.known || !this.#engine.network || !this.#licence.holds) {
      return this.#writeDown(session, end);
    }
    this.#seq += 1;
    const body = { seq: this.#seq, client_time: this.#engine.now.toISOString() };
    this.#background.run(async () => {
      const params = { id: session.session_id };
      const answer = await this.#licence.send('sendHeartbeat', { params, body });
      if (answer.ok) return;
      if (answer.code === 'session_not_found') session.known = false;
      if (answer.code === 'session_conflict' && this.#session === session) {
        session.running = false;
        this.#start(end - MINUTE);
      }
      this.#writeDown(this.#session ?? session, end);
    });
  }

  #writeDown(session: StoredSession, end: number): void {
    this.#correct();
    const { played } = session;
    const from = this.#server.at(end - MINUTE);
    const to = this.#server.at(end).toISOString();
    const last = played.at(-1);
    const apart = last ? Math.abs(from.getTime() - Date.parse(last.to)) : Infinity;
    if (last && apart < 1000) last.to = to;
    else played.push({ from: from.toISOString(), to });
    this.#store.save();
  }

  /** What was written down, as the server takes it. */
  #batch(): { body: { sessions: OfflineSession[] } } | null {
    const oldest = this.#server.now.getTime() - KEPT_MS;
    const { platform } = this.#config;
    for (const session of this.#store.queue.sessions) {
      session.played = session.played.filter(({ from }) => Date.parse(from) >= oldest);
    }
    const sessions = this.#store.queue.sessions
      .filter((session) => session.played.length > 0 && !this.#guessed.has(session))
      .slice(0, SESSIONS_AT_ONCE)
      .map(({ session_id, version, started_at, ended_at, played }) => ({
        ...{ session_id, version, platform, started_at, ended_at },
        played: played.slice(0, INTERVALS_AT_ONCE).map((one) => ({ ...one })),
      }));
    return sessions.length > 0 ? { body: { sessions } } : null;
  }

  /** Whatever the server says about them, they are not sent again. */
  #forget(sent: readonly OfflineSession[]): void {
    for (const { session_id, ended_at, played } of sent) {
      const session = this.#store.queue.sessions.find((one) => one.session_id === session_id);
      if (!session) continue;
      session.known = true;
      const until = new Map(played.map(({ from, to }) => [from, to]));
      session.played = session.played.flatMap(({ from, to }) => {
        const done = until.get(from);
        if (done === undefined) return [{ from, to }];
        // It has grown since.
        return Date.parse(to) > Date.parse(done) ? [{ from: done, to }] : [];
      });
      // The batch has said that it ended.
      if (ended_at !== null && isDone(session)) this.#drop((one) => one === session);
    }
    this.#store.save();
  }

  #drop(which: (session: StoredSession) => boolean): void {
    const { queue } = this.#store;
    const left = queue.sessions.filter((session) => !which(session));
    if (left.length === queue.sessions.length) return;
    queue.sessions = left;
    this.#store.save();
  }
}

/** Whether it has ended, and none of its time waits. */
const isDone = ({ running, ended_at, played }: StoredSession): boolean =>
  !running && ended_at !== null && played.length === 0;
