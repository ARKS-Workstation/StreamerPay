import { describe, expect, it } from 'vitest';

import { gather } from './gather';

describe('looking things up together', () => {
  /** A look that ends when the test says so. */
  function slowly({ atOnce = 1, most = 100 } = {}) {
    const looks: { keys: readonly string[]; end: (failure?: Error) => void }[] = [];
    const ask = gather<string>(
      (keys) =>
        new Promise((resolve, reject) => {
          looks.push({
            keys,
            end: (failure) => {
              if (failure) reject(failure);
              else
                resolve(
                  new Map(keys.filter((key) => key !== 'nobody').map((key) => [key, `${key}!`])),
                );
            },
          });
        }),
      { atOnce, most },
    );
    return { looks, ask };
  }
  const settled = () => new Promise((done) => setImmediate(done));

  it('looks at once for whoever is alone', async () => {
    const { looks, ask } = slowly();
    const maya = ask('maya');
    expect(looks.map(({ keys }) => keys)).toEqual([['maya']]);
    looks[0]?.end();
    expect(await maya).toBe('maya!');
  });

  it('looks once for all who ask meanwhile, and gives each their own', async () => {
    const { looks, ask } = slowly();
    const first = ask('maya');
    const others = Promise.all(['tom', 'ada', 'nobody', 'tom'].map(ask));
    expect(looks).toHaveLength(1);
    looks[0]?.end();
    await first;
    await settled();
    expect(looks.map(({ keys }) => keys)).toEqual([['maya'], ['tom', 'ada', 'nobody']]);
    looks[1]?.end();
    expect(await others).toEqual(['tom!', 'ada!', undefined, 'tom!']);
  });

  it('has no more looks under way than it may, and none that is larger', async () => {
    const { looks, ask } = slowly({ atOnce: 2, most: 3 });
    const all = Promise.all(Array.from({ length: 10 }, (_, nth) => ask(`n${nth}`)));
    expect(looks.map(({ keys }) => keys.length)).toEqual([1, 1]);
    for (let nth = 0; nth < looks.length; nth += 1) {
      looks[nth]?.end();
      await settled();
      expect(looks.length - nth - 1).toBeLessThanOrEqual(2);
    }
    expect(looks.map(({ keys }) => keys.length)).toEqual([1, 1, 3, 3, 2]);
    expect(await all).toHaveLength(10);
  });

  it('fails those who waited for a look that failed, and goes on with the next', async () => {
    const { looks, ask } = slowly();
    const first = ask('maya');
    const second = ask('tom');
    looks[0]?.end(new Error('the database is away'));
    await expect(first).rejects.toThrow('the database is away');
    await settled();
    looks[1]?.end();
    expect(await second).toBe('tom!');
  });
});
