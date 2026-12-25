import { describe, expect, it } from 'vitest';

import { readTestKeys } from './cli';
import type { Command, Screen } from './control';
import { MockWorld } from './mock-world';
import { RuleBroken } from './rules';
import { runInProcess, type Result } from './runner';
import { SCENARIOS, type Scenario } from './scenarios';

const keys = await readTestKeys();

const NOTHING: Screen = {
  ...{ may_play: false, licence: null, eula: null, activation: null, go_online: false },
  licence_over: false,
  ...{ update: null, opened: [], asks_for_crash_log: false, badge: null },
};

/** A game that sends no request, and gives this answer to a command. */
const puppet =
  (respond: (command: Command, runner: string) => Promise<object> | object) =>
  async (runner: string): Promise<void> => {
    let answer: object = {};
    for (;;) {
      const response = await fetch(`${runner}/control`, {
        method: 'POST',
        body: JSON.stringify(answer),
      });
      const command = (await response.json()) as Command;
      if (command.do === 'finish') return;
      answer = { id: command.id, ...(await respond(command, runner)) };
    }
  };

const run = (
  game: ReturnType<typeof puppet>,
  scenarios: readonly Scenario[] = SCENARIOS,
  options: { world?: MockWorld; patienceMs?: number } = {},
): Promise<Result[]> =>
  runInProcess(game, { world: new MockWorld(keys), keys, scenarios, ...options });

describe('the scenarios', () => {
  it('have names of their own', () => {
    expect(new Set(SCENARIOS.map(({ id }) => id)).size).toBe(SCENARIOS.length);
    for (const { id } of SCENARIOS) expect(id).toMatch(/^[a-z]+(-[a-z]+)*$/);
  });

  it('are about all that plan 8.6 and the exit of M3a ask for', () => {
    const titles = SCENARIOS.map(({ id, title }) => `${id}: ${title}`).join('\n');
    for (const about of [
      ...[/^activation: /m, /^offline-token: /m, /^tampered-manifest: AT-32/m],
      ...[/^older-manifest: AT-33/m, /^heartbeats: AT-29/m, /^offline-batch: AT-29/m],
      /^outage: /m,
    ]) {
      expect(titles).toMatch(about);
    }
  });

  it('are failed by a game that does nothing, and by one that says yes to everything', async () => {
    const yes = {
      ...{ ...NOTHING, may_play: true },
      ...{ activation: { user_code: 'WDJB-MJHT', verification_uri: 'https://x.example/activate' } },
      licence: { id: '7f9c24e8-3b1a-4c7d-9e52-0a6b8c4d1f30', kind: 'creator' },
    };
    for (const screen of [NOTHING, yes]) {
      const results = await run(puppet(() => ({ screen })));
      expect(results.map(({ id }) => id)).toEqual(SCENARIOS.map(({ id }) => id));
      expect(results.filter(({ ok }) => ok)).toEqual([]);
      for (const { broken } of results) expect(broken).toMatch(/^It .+\.$/);
    }
  });
});

describe('the runner', () => {
  const scenario = (id: string, run: Scenario['run']): Scenario => ({ id, title: id, run });
  const begins = scenario('begins', (scene) => scene.begin());

  it('goes on after a scenario that went wrong, with a new install and nothing broken', async () => {
    const commands: string[] = [];
    const world = new MockWorld(keys);
    const results = await run(
      puppet(async (command, runner) => {
        commands.push(command.do === 'launch' && command.fresh ? 'fresh launch' : command.do);
        if (command.do === 'play') await fetch(`${runner}/v1/elsewhere`).catch(() => undefined);
        return { screen: NOTHING };
      }),
      [
        scenario('one', async (scene) => {
          await scene.begin();
          scene.wire.break({ kind: 'unreachable' });
          await scene.do('play', {});
          scene.wire.mend();
          scene.wire.break({ kind: 'answer', status: 403, body: 'Not here.' });
          await scene.do('play', {});
          throw new RuleBroken('It is wrong.');
        }),
        scenario('two', async (scene) => {
          await scene.begin();
          expect(scene.wire.exchanges).toEqual([]);
          await scene.do('play', {});
        }),
        begins,
      ],
      { world },
    );
    expect(results).toEqual([
      {
        ...{ id: 'one', title: 'one', ok: false, broken: 'It is wrong.' },
        requests: [
          '2027-03-01T08:00:00.000Z GET /v1/elsewhere: no answer (unreachable)',
          '2027-03-01T08:00:00.000Z GET /v1/elsewhere: 403 (answer)',
        ],
      },
      {
        ...{ id: 'two', title: 'two', ok: false },
        broken: 'It sends `GET /v1/elsewhere`, which is not in the contract.',
        requests: ['2027-03-01T08:00:00.000Z GET /v1/elsewhere: 404 not_found'],
      },
      { id: 'begins', title: 'begins', ok: true },
    ]);
    expect(commands).toEqual([
      ...['fresh launch', 'play', 'play', 'quit'],
      ...['fresh launch', 'play', 'quit'],
      ...['fresh launch', 'quit'],
    ]);
  });

  it('reports what a game could not do', async () => {
    const results = await run(
      puppet(({ do: name }) => (name === 'launch' ? { error: 'no such scene' } : {})),
      [begins],
    );
    expect(results[0]?.broken).toBe('It could not carry out `launch`: no such scene');
  });

  it('gives up on a game that is gone', async () => {
    const started = Date.now();
    let waits = 0;
    const results = await run(
      puppet(async ({ do: name }) => {
        // It never comes back from its first launch.
        if (name === 'launch' && (waits += 1) === 1) {
          await new Promise((resolve) => setTimeout(resolve, 1500));
        }
        return { screen: NOTHING };
      }),
      [begins, begins, begins],
      { patienceMs: 100 },
    );
    expect(results.map(({ broken }) => broken)).toEqual([
      'It gave no answer to `launch` in 0.1 s.',
      'It does not pick up its commands any more.',
      'It does not pick up its commands any more.',
    ]);
    expect(Date.now() - started).toBeLessThan(4000);
  });

  it('blames no game for a fault of the server', async () => {
    const failing = {
      ...{ issuer: 'x', now: new Date(0), reset: async () => undefined },
      answer: () => Promise.reject(new Error('no database')),
    } as unknown as MockWorld;
    const asking = puppet(async (_, runner) => {
      await fetch(`${runner}/v1/elsewhere`).catch(() => undefined);
      return { screen: NOTHING };
    });
    await expect(run(asking, [begins], { world: failing })).rejects.toThrow(
      expect.objectContaining({
        message: 'The server failed in `begins`',
        cause: new Error('no database'),
      }),
    );
    // Nor for one of the scenario itself.
    const wrong = scenario('wrong', () => Promise.reject(new TypeError('oops')));
    await expect(
      run(
        puppet(() => ({ screen: NOTHING })),
        [wrong],
      ),
    ).rejects.toThrow('oops');
  });
});
