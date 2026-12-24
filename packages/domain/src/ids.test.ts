import { describe, expect, it } from 'vitest';

import { isUuidv7, uuidv7, uuidv7Floor, uuidv7Time } from './ids';

describe('uuidv7', () => {
  it('produces RFC 9562 version-7 UUIDs with the right variant', () => {
    for (let i = 0; i < 1000; i += 1) {
      const id = uuidv7();
      expect(isUuidv7(id)).toBe(true);
      expect(id[14]).toBe('7');
      expect('89ab').toContain(id[19]);
    }
  });

  it('encodes the creation time', () => {
    const before = Date.now();
    const id = uuidv7();
    const after = Date.now();
    expect(uuidv7Time(id)).toBeGreaterThanOrEqual(before);
    expect(uuidv7Time(id)).toBeLessThanOrEqual(after + 1);
    expect(uuidv7Time(uuidv7(() => 1_765_000_000_000))).toBeGreaterThanOrEqual(1_765_000_000_000);
  });

  it('sorts in creation order and never repeats, even within one millisecond', () => {
    const ids = Array.from({ length: 20_000 }, () => uuidv7());
    expect([...ids].sort()).toEqual(ids);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('stays ordered when the clock stands still or goes backwards', () => {
    let clock = 2_000_000_000_000;
    const tick = () => clock;
    const ids: string[] = [];
    for (let i = 0; i < 5000; i += 1) ids.push(uuidv7(tick));
    clock -= 10;
    for (let i = 0; i < 100; i += 1) ids.push(uuidv7(tick));
    expect([...ids].sort()).toEqual(ids);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('gives the floor of a moment: below every ID made then, above every earlier one', () => {
    const at = 2_100_000_000_000;
    const floor = uuidv7Floor(at);
    expect(isUuidv7(floor)).toBe(true);
    expect(uuidv7Time(floor)).toBe(at);
    const earlier = uuidv7(() => at - 1);
    const then = uuidv7(() => at);
    expect([then, floor, earlier].sort()).toEqual([earlier, floor, then]);
    // Also before 1 January 1970, for a clock that is badly wrong.
    expect(isUuidv7(uuidv7Floor(-1))).toBe(true);
  });
});
