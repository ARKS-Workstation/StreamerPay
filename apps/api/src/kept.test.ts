import { describe, expect, it, vi } from 'vitest';

import { keepAnswers } from './kept';

describe('answers that are kept for a while', () => {
  let now = 0;
  const clock = () => now;

  it('gives the same answer until its time is over, then a new one', async () => {
    const kept = keepAnswers<number>(30, { clock });
    let n = 0;
    const make = vi.fn(async () => (n += 1));
    expect(await kept('a', make)).toBe(1);
    now = 29_999;
    expect(await kept('a', make)).toBe(1);
    expect(await kept('b', make)).toBe(2);
    now = 30_000;
    expect(await kept('a', make)).toBe(3);
    expect(make).toHaveBeenCalledTimes(3);
  });

  it('makes one answer for all who ask at the same time', async () => {
    const kept = keepAnswers<string>(30, { clock });
    let done: (answer: string) => void = () => undefined;
    const make = vi.fn(() => new Promise<string>((resolve) => (done = resolve)));
    const asked = [kept('a', make), kept('a', make), kept('a', make)];
    done('one');
    expect(await Promise.all(asked)).toEqual(['one', 'one', 'one']);
    expect(make).toHaveBeenCalledOnce();
  });

  it('does not keep a failure', async () => {
    const kept = keepAnswers<string>(30, { clock });
    await expect(kept('a', () => Promise.reject(new Error('no database')))).rejects.toThrow(
      'no database',
    );
    expect(await kept('a', async () => 'back')).toBe('back');
  });

  it('keeps no more than it is told to, the last asked for', async () => {
    const kept = keepAnswers<string>(30, { clock, most: 2 });
    const make = vi.fn(async () => 'x');
    for (const asked of ['a', 'b', 'c']) await kept(asked, make);
    await kept('c', make);
    await kept('b', make);
    expect(make).toHaveBeenCalledTimes(3);
    await kept('a', make);
    expect(make).toHaveBeenCalledTimes(4);
  });
});
