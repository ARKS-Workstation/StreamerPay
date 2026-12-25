import { beforeEach, describe, expect, it, onTestFinished } from 'vitest';

import { readTestKeys } from './cli';
import { ControlDesk, type Command, type Screen } from './control';
import { MockWorld } from './mock-world';
import { openWire } from './wire';

const world = new MockWorld(await readTestKeys());
const SCREEN: Screen = {
  ...{ may_play: true, licence: null, eula: null, activation: null, go_online: false },
  licence_over: false,
  ...{ update: null, opened: [], asks_for_crash_log: false, badge: null },
};

let desk: ControlDesk;
let runner: string;
/** The game asks for its next command, with this answer. */
const take = async (answer: object, signal?: AbortSignal): Promise<Command> => {
  const response = await fetch(`${runner}/control`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(answer),
    ...(signal ? { signal } : {}),
  });
  return (await response.json()) as Command;
};
/** The same, where nobody looks at what comes next. */
const answer = (given: object): void => void take(given).catch(() => undefined);

beforeEach(async () => {
  desk = new ControlDesk({ patienceMs: 300 });
  const { url, close } = await openWire(world, { desk });
  onTestFinished(close);
  runner = url;
});

describe('the control interface', () => {
  it('hands out one command after another, and gets what the player sees', async () => {
    let arrived = false;
    void desk.arrival.then(() => (arrived = true));
    const next = take({});
    await expect.poll(() => arrived).toBe(true);
    const played = desk.send('play', {});
    const command = await next;
    expect(command).toEqual({ id: 1, do: 'play' });
    expect(() => desk.send('quit', {})).toThrow('play has not been answered yet');

    const following = take({ id: 1, screen: { ...SCREEN, more: 'than the contract has' } });
    expect(await played).toMatchObject(SCREEN);
    const waited = desk.send('wait', { seconds: 60 });
    expect(await following).toEqual({ id: 2, do: 'wait', seconds: 60 });

    const last = take({ id: 2, screen: { ...SCREEN, may_play: false } });
    expect((await waited).may_play).toBe(false);
    desk.finish();
    expect(await last).toEqual({ id: 3, do: 'finish' });
    // For a game that missed it.
    expect(await take({})).toEqual({ id: 3, do: 'finish' });
  });

  it('tells what the game could not do, or left out of its answer', async () => {
    const failure = async (say: (id: number) => object) => {
      const sent = desk.send('play', {}).catch((error: Error) => error.message);
      const { id } = await take({});
      answer(say(id));
      return sent;
    };
    expect(await failure((id) => ({ id, error: 'no scene' }))).toBe(
      'It could not carry out `play`: no scene',
    );
    expect(await failure((id) => ({ id }))).toMatch(/^In its answer to `play`, `screen` must/);
    expect(await failure((id) => ({ id, screen: { ...SCREEN, may_play: 'yes' } }))).toMatch(
      /^In its answer to `play`, `screen\/may_play` must be boolean/,
    );
  });

  it('waits only so long for an answer, and knows whether the game comes back', async () => {
    await expect(desk.send('play', {})).rejects.toThrow('It gave no answer to `play` in 0.3 s.');
    expect(desk.silent).toBe(true);
    // It comes back with an answer that nobody waits for any more.
    const next = take({ id: 1, screen: SCREEN });
    await expect.poll(() => desk.silent).toBe(false);
    const quit = desk.send('quit', {});
    expect(await next).toEqual({ id: 2, do: 'quit' });
    answer({ id: 2, screen: SCREEN });
    await quit;
  });

  it('gives a command again that the game never got', async () => {
    const gone = new AbortController();
    const lost = take({}, gone.signal).catch(() => 'gone');
    await desk.arrival;
    gone.abort();
    expect(await lost).toBe('gone');
    const played = desk.send('play', {});
    expect(await take({})).toEqual({ id: 1, do: 'play' });
    // The answer to another command is none to this one.
    expect(await take({ id: 0, screen: SCREEN })).toEqual({ id: 1, do: 'play' });
    answer({ id: 1, screen: SCREEN });
    await played;
  });
});
