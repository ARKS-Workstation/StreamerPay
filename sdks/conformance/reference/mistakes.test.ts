import { randomUUID } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { readTestKeys } from '../src/cli';
import type { GameConfig, Screen } from '../src/control';
import { MockWorld } from '../src/mock-world';
import { runInProcess } from '../src/runner';
import { SCENARIOS } from '../src/scenarios';
import { GameClient } from './client';
import type { Engine, StoredName } from './engine';
import { playSample } from './sample';

const keys = await readTestKeys();

/** One mistake that an SDK can make, and what the suite says about it. */
interface Mistake {
  scenario: string;
  sdk: string;
  broken: string;
  Client?: typeof GameClient;
  /** What it does wrong on the wire. */
  sends?: (request: Sent) => Promise<Response>;
}

interface Sent {
  /** The path, without `/v1/game`. */
  path: string;
  query: Record<string, string>;
  body: Record<string, unknown>;
  headers: Record<string, string>;
  /** Sends it, with this changed in it. */
  send: (change?: { query?: object; body?: object; headers?: object }) => Promise<Response>;
}

/** A client in another surrounding: with this changed in its engine or in its configuration. */
const inside = (
  engine: (real: Engine) => Partial<Engine>,
  config: (real: GameConfig) => Partial<GameConfig> = () => ({}),
): typeof GameClient =>
  class extends GameClient {
    constructor(real: GameConfig, device: Engine) {
      super({ ...real, ...config(real) }, changed(device, engine(device)));
    }
  };
/** The engine as it is, but for these. Its clocks go on. */
const changed = (engine: Engine, change: Partial<Engine>): Engine =>
  new Proxy(engine, {
    get: (real, name) => {
      const from = name in change ? change : real;
      const value: unknown = Reflect.get(from, name);
      return typeof value === 'function' ? (value.bind(from) as unknown) : value;
    },
  });
/** A client that has its time from here, and never notices when it goes on by more than a moment. */
const unaware = (clock: () => (real: Engine) => number): typeof GameClient =>
  class extends GameClient {
    readonly #moves: () => boolean;
    constructor(config: GameConfig, real: Engine) {
      const seconds = clock();
      let uptime = seconds(real);
      const engine = changed(real, {
        get uptime() {
          return uptime;
        },
        get now() {
          return new Date(real.now.getTime() - (seconds(real) - uptime) * 1000);
        },
      });
      super(config, engine);
      this.#moves = () => {
        const left = seconds(real) - uptime;
        uptime += Math.min(left, 30);
        return left > 30;
      };
    }
    override update() {
      while (this.#moves()) super.update();
      super.update();
    }
  };
const trusting = (purpose: 'licence' | 'release') => {
  const { kid, public_pem, jwk } =
    keys.find((key) => key.purpose === purpose && key.slot === 'unknown') ?? keys[0] ?? never();
  return { kid, public_pem, n: jwk.n ?? '', e: jwk.e ?? '' };
};
const never = (): never => {
  throw new Error('there are no TEST keys');
};

/** What it remembers, without the mark of the run before. */
const withoutRun = (saved: string | null): string | null =>
  saved?.replace(/"run":\{[^}]*\}/, '"run":null') ?? null;

/** What the server said, as another answer. */
const answers = async (response: Response, change: (text: string) => string) =>
  new Response(change(await response.text()), response);
const newKey = () => ({ 'idempotency-key': randomUUID() });

/** Whether the last answer of the server was one that a careless SDK takes for the end. */
let refused = false;
/** The device of the client below. */
let device: Engine | null = null;
class Nervous extends GameClient {
  override get mayPlay(): boolean {
    return super.mayPlay && !refused;
  }
}

const MISTAKES: Mistake[] = [
  {
    scenario: 'activation',
    sdk: 'takes the licence agreement for granted',
    broken: 'It does not show the licence agreement that `eula` names.',
    Client: inside((real) => ({
      load: (name) => real.load(name)?.replace('"eula":null', '"eula":"1.2.0"') ?? null,
    })),
  },
  {
    scenario: 'activation',
    sdk: 'polls as often as it likes',
    broken: 'It polls more often than every `interval` seconds.',
    Client: inside((real) => ({
      get uptime() {
        return real.uptime * 5;
      },
    })),
  },
  {
    scenario: 'activation',
    sdk: 'keeps its licence in memory only',
    broken: 'It has lost its licence when it starts again.',
    Client: inside(() => {
      const memory = new Map<StoredName, string>();
      return {
        load: (name) => memory.get(name) ?? null,
        save: (name, text) => void (text === null ? memory.delete(name) : memory.set(name, text)),
      };
    }),
  },
  {
    scenario: 'activation',
    sdk: 'says which device it is',
    broken: 'it has no `body.serial`',
    sends: ({ path, send }) =>
      send(path === '/device-codes' ? { body: { serial: 'C02XL0GSJGH5' } } : {}),
  },
  {
    scenario: 'activation-slow-down',
    sdk: 'takes `slow_down` for `authorization_pending`',
    broken: 'It does not add 5 seconds to its interval, for this and every later poll',
    sends: async ({ send }) =>
      answers(await send(), (text) => text.replace('slow_down', 'authorization_pending')),
  },
  {
    scenario: 'activation-lost-answer',
    sdk: 'polls with another key each time',
    broken: 'When the answer with the licence is lost, it does not get it by polling again.',
    sends: ({ path, send }) => send(path === '/token' ? { headers: newKey() } : {}),
  },
  {
    scenario: 'activation-ends',
    sdk: 'does not hear a no',
    broken: 'It still shows a user code that was turned down.',
    sends: async ({ send }) =>
      answers(await send(), (text) => text.replace('access_denied', 'authorization_pending')),
  },
  {
    scenario: 'offline-token',
    sdk: 'plays only with a connection',
    broken: 'It does not let the player play without a connection.',
    Client: class extends GameClient {
      readonly #engine: Engine;
      constructor(config: GameConfig, engine: Engine) {
        super(config, engine);
        this.#engine = engine;
      }
      override get mayPlay() {
        return super.mayPlay && this.#engine.network;
      }
    },
  },
  {
    scenario: 'offline-token',
    sdk: 'never looks at the time its licence token runs out',
    broken: 'It lets somebody play without a connection when the licence token has run out.',
    Client: class extends GameClient {
      readonly #engine: Engine;
      constructor(config: GameConfig, engine: Engine) {
        super(config, engine);
        this.#engine = engine;
      }
      override get mayPlay() {
        return /"licence_token":"/.test(this.#engine.load('licence') ?? '');
      }
    },
  },
  {
    scenario: 'renewal',
    sdk: 'renews its licence at every start',
    broken: 'It renews a licence token that is less than 24 hours old.',
    Client: inside((real) => ({
      get now() {
        return new Date(real.now.getTime() + 2 * 86_400_000);
      },
    })),
  },
  {
    scenario: 'renewal',
    sdk: 'gives up its licence over any code it does not know',
    broken: 'It gives up its licence token over a code that it does not know.',
    Client: Nervous,
    sends: async ({ send }) => {
      const answer = await send();
      refused = (await answer.clone().text()).includes('a_later_code');
      return answer;
    },
  },
  {
    scenario: 'renewal',
    sdk: 'does not mind that its licence token is refused',
    broken: 'It does not renew its licence token when a request gets `licence_invalid`.',
    sends: async ({ send }) =>
      answers(await send(), (text) => text.replace(/licence_(invalid|expired|revoked)/, 'later')),
  },
  {
    scenario: 'renewal',
    sdk: 'asks again and again after a no',
    broken: 'It sends `refreshLicence` more than 10 times in a minute.',
    sends: async ({ path, send }) => {
      let answer = await send();
      for (let tries = 0; tries < 10 && path === '/token/refresh' && !answer.ok; tries += 1) {
        answer = await send();
      }
      return answer;
    },
  },
  {
    scenario: 'forged-licence',
    sdk: 'trusts a key that is not ours',
    broken: 'It takes a licence token it must refuse',
    Client: inside(
      () => ({}),
      ({ licence_keys }) => ({ licence_keys: [...licence_keys, trusting('licence')] }),
    ),
  },
  {
    scenario: 'licence-ends',
    sdk: 'plays on until its licence token runs out, whatever the server says',
    broken: 'It does not tell the player that this session is the last one',
    sends: async ({ send }) =>
      answers(await send(), (text) => text.replace(/licence_(ended|revoked)/, 'a_later_code')),
  },
  {
    scenario: 'licence-ends',
    sdk: 'stops the player as soon as the server says that the licence has ended',
    broken: 'It stops the player in the middle of play when the server has said',
    Client: Nervous,
    sends: async ({ send }) => {
      const answer = await send();
      refused ||= (await answer.clone().text()).includes('licence_ended');
      return answer;
    },
  },
  {
    scenario: 'licence-ends',
    sdk: 'forgets its refresh token when the licence has ended',
    broken: 'It has the player activate the game again when a licence that had ended is back.',
    Client: inside((real) => ({
      load: (name) =>
        real.load(name)?.replace(/("licence_token":null,"refresh_token":)"[^"]*"/, '$1null') ??
        null,
    })),
  },
  {
    scenario: 'licence-returns',
    sdk: 'still wants its code typed when a renewal has brought the licence back',
    broken: 'It still shows a user code when its licence is back.',
    Client: class extends GameClient {
      #shown: Screen['activation'] = null;
      override screen() {
        const { activation, ...rest } = super.screen();
        this.#shown = activation ?? this.#shown;
        return { ...rest, activation: this.#shown };
      }
    },
  },
  {
    scenario: 'licence-stays',
    sdk: 'takes any no for the end of its licence',
    broken: 'It stops the player when the account was deleted',
    sends: async ({ send }) =>
      answers(await send(), (text) => text.replace('licence_invalid', 'licence_revoked')),
  },
  {
    scenario: 'copied-install',
    sdk: 'keeps its install ID for ever',
    broken: 'After `refresh_token_reused` it activates with the install ID that the other computer',
    sends: async ({ send }) =>
      answers(await send(), (text) => text.replace('refresh_token_reused', 'invalid_grant')),
  },
  {
    scenario: 'update',
    sdk: 'asks for a download with the key of the last one',
    broken: 'It opens an address that no longer works.',
    sends: ({ path, send }) =>
      send(path.endsWith('/downloads') ? { headers: { 'idempotency-key': 'download' } } : {}),
  },
  {
    scenario: 'tampered-manifest',
    sdk: 'trusts a release key that is not ours',
    broken: 'It takes a manifest it must refuse',
    Client: inside(
      () => ({}),
      ({ release_keys }) => ({ release_keys: [...release_keys, trusting('release')] }),
    ),
  },
  {
    scenario: 'older-manifest',
    sdk: 'forgets which manifest it had last',
    broken: 'It takes an older manifest that is played back.',
    Client: inside((real) => ({
      load: (name) =>
        real.load(name)?.replace(/"manifest_seq":\{.*?\}/, '"manifest_seq":{}') ?? null,
    })),
  },
  {
    scenario: 'left-channel',
    sdk: 'follows the channel of its build for ever',
    broken: 'It offers no update to a build of the `playtest` channel under a `creator` licence.',
    sends: ({ path, query, send }) =>
      path.endsWith('/manifest') && query.version === '0.9.0'
        ? send({ query: { channel: 'playtest' } })
        : send(),
  },
  {
    scenario: 'left-channel',
    sdk: 'does not hear that somebody has switched early builds off',
    broken: 'It gives up when it hears `wrong_licence_kind` for the `early` channel.',
    sends: async ({ send }) =>
      answers(await send(), (text) => text.replace('wrong_licence_kind', 'a_later_code')),
  },
  {
    scenario: 'heartbeats',
    sdk: 'does not send the minutes whose heartbeats got lost',
    broken: 'of 20 minutes of play.',
    sends: async ({ path, body, send }) => {
      if (path !== '/sessions/batch') return send();
      const { sessions } = body as { sessions: { session_id: string }[] };
      const results = sessions.map(({ session_id }) => ({
        ...{ session_id, status: 'accepted', minutes_added: 0 },
      }));
      return Response.json({ results });
    },
  },
  {
    scenario: 'heartbeats',
    sdk: "writes minutes down by the device's clock",
    broken: 'and the clock of the device is an hour behind.',
    Client: inside((real) => {
      device = real;
      return {};
    }),
    sends: async ({ send }) => {
      const answer = await send();
      const headers = new Headers(answer.headers);
      if (device) headers.set('date', device.now.toUTCString());
      return new Response(await answer.text(), { status: answer.status, headers });
    },
  },
  {
    scenario: 'offline-batch',
    sdk: 'sends each batch once more',
    broken: 'It sends offline play again when it has the answer to it.',
    sends: async ({ path, send }) => {
      const answer = await send();
      if (path === '/sessions/batch' && answer.ok) await send({ headers: newKey() });
      return answer;
    },
  },
  {
    scenario: 'offline-batch',
    sdk: 'counts the time in which the device slept',
    broken: 'minutes of play, and there were only 65.',
    Client: unaware(() => (real) => real.uptime),
  },
  {
    scenario: 'offline-batch',
    sdk: "leaves that out, and measures play with the device's clock",
    broken: 'minutes of play, and there were only 85.',
    Client: unaware(() => {
      let [slept, seen] = [0, Infinity];
      return ({ now, uptime }) => {
        if (uptime - seen > 60) slept += uptime - seen;
        seen = uptime;
        return now.getTime() / 1000 - slept;
      };
    }),
  },
  {
    scenario: 'play-old',
    sdk: 'forgets old play only when the server has said what time it is',
    broken: 'It still has play that is more than 30 days old.',
    // Then it waits for that also where there is no network.
    Client: inside(() => ({ network: true })),
  },
  {
    scenario: 'outage',
    sdk: 'plays only when our servers answer',
    broken: 'It stops the player because our servers are down.',
    Client: Nervous,
    sends: async ({ send }) => {
      const answer = await send();
      refused = answer.status >= 500;
      return answer;
    },
  },
  {
    scenario: 'outage',
    sdk: 'does not wait between two tries',
    broken: 'times in 20 minutes while our servers are down.',
    Client: inside((real) => ({
      get uptime() {
        return real.uptime * 60;
      },
    })),
  },
  {
    scenario: 'outage',
    sdk: 'takes whatever says 200 for our answer',
    broken: 'The server has counted only',
    sends: async ({ path, body, send }) =>
      answers(await send(), (text) =>
        path.startsWith('/sessions') && text === '{}'
          ? JSON.stringify({
              ...{ session_id: body.session_id ?? path.split('/')[2], ended_at: null },
              ...{ started_at: body.started_at ?? body.client_time, last_seq: body.seq ?? 0 },
            })
          : text,
      ),
  },
  {
    scenario: 'crash-log',
    sdk: 'does not ask before it sends a crash log',
    broken: 'It does not ask if it may send the log of a crash.',
    Client: class extends GameClient {
      override update() {
        this.sendCrashLog(true);
        super.update();
      }
    },
  },
  {
    scenario: 'crash-log',
    sdk: 'takes each try for another crash',
    broken: 'It reports one crash twice, with two IDs.',
    sends: ({ path, send }) =>
      send(path === '/crashes' ? { body: { crash_id: randomUUID() } } : {}),
  },
  {
    scenario: 'crash-early',
    sdk: 'takes only a session with no end for a crash',
    broken: 'It does not notice that the game died before anybody played it.',
    Client: inside((real) => ({
      load: (name) => {
        const saved = real.load(name);
        return saved?.includes('"running":true') ? saved : withoutRun(saved);
      },
    })),
  },
  {
    scenario: 'crash-without-licence',
    sdk: 'gives up when the server refuses its licence token',
    broken: 'It loses the log of a crash when its device was removed.',
    sends: ({ path, headers, send }) =>
      path === '/crashes' && !headers.authorization
        ? Promise.resolve(Response.json({ error: { code: 'invalid_request' } }, { status: 400 }))
        : send(),
  },
  {
    scenario: 'crash-old',
    sdk: 'keeps the log of a crash until somebody says something about it',
    broken: 'It still asks about a crash that is more than 30 days old.',
    Client: inside((real) => ({
      load: (name) =>
        real
          .load(name)
          ?.replace(/"occurred_at":"[^"]*"/, `"occurred_at":"${real.now.toISOString()}"`) ?? null,
    })),
  },
  {
    scenario: 'chapters',
    sdk: 'takes each try for another event',
    broken: 'It sends `ch2` twice, as two events.',
    sends: ({ path, body, send }) => {
      if (path !== '/events') return send();
      const { events } = body as { events: object[] };
      return send({
        body: { events: events.map((event) => ({ ...event, event_id: randomUUID() })) },
        headers: newKey(),
      });
    },
  },
  {
    scenario: 'chapters-old',
    sdk: 'keeps a chapter until it can send it, however long that takes',
    broken: 'It still has a chapter that the player reached more than 30 days ago.',
    Client: inside((real) => ({
      load: (name) =>
        real
          .load(name)
          ?.replace(/"occurred_at":"[^"]*"/g, `"occurred_at":"${real.now.toISOString()}"`) ?? null,
    })),
  },
  {
    scenario: 'badge',
    sdk: 'leaves the badge in a cutscene',
    broken: 'It shows the badge in a cutscene.',
    Client: class extends GameClient {
      override showBadge() {}
    },
  },
  {
    scenario: 'badge',
    sdk: 'flashes whatever the options of the game say',
    broken: "It flashes though the game's own option for less flashing is on",
    Client: class extends GameClient {
      override reduceFlashing() {}
    },
  },
  {
    scenario: 'badge',
    sdk: 'writes the words of the badge itself',
    broken: 'It does not show the words of the answer in the badge',
    Client: class extends GameClient {
      override screen() {
        const { badge, ...rest } = super.screen();
        return { ...rest, badge: badge && { ...badge, text: 'Use my code: MAYA' } };
      }
    },
  },
];

describe('the scenarios', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    refused = false;
  });

  it.each(MISTAKES)(
    '$scenario: catches an SDK that $sdk',
    { timeout: 30_000 },
    async ({ scenario: id, broken, Client = GameClient, sends = ({ send }) => send() }) => {
      const real = globalThis.fetch;
      vi.stubGlobal('fetch', (input: string | URL, init: RequestInit = {}) => {
        const url = new URL(input);
        if (!url.pathname.startsWith('/v1/game')) return real(input, init);
        const headers = init.headers as Record<string, string>;
        const body = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as Sent['body'];
        return sends({
          ...{ path: url.pathname.slice('/v1/game'.length), body, headers },
          query: Object.fromEntries(url.searchParams),
          send: (change = {}) => {
            const to = new URL(url);
            for (const [name, value] of Object.entries(change.query ?? {})) {
              to.searchParams.set(name, String(value));
            }
            return real(to, {
              ...init,
              headers: { ...headers, ...change.headers },
              ...(init.body ? { body: JSON.stringify({ ...body, ...change.body }) } : {}),
            });
          },
        });
      });
      const world = new MockWorld(keys);
      const [result] = await runInProcess((runner) => playSample(runner, Client), {
        ...{ world, keys, scenarios: SCENARIOS.filter((scenario) => scenario.id === id) },
      });
      expect(result).toMatchObject({ id, ok: false, broken: expect.stringContaining(broken) });
    },
  );

  it('each catch a mistake of its own', () => {
    expect(new Set(MISTAKES.map(({ scenario }) => scenario))).toEqual(
      new Set(SCENARIOS.map(({ id }) => id)),
    );
  });
});
