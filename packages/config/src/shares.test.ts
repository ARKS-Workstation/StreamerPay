import { describe, expect, it } from 'vitest';

import { formatShare } from './shares';

describe('a share as we write it', () => {
  it('is a percentage, with no more digits than it needs', () => {
    expect(formatShare(3000)).toBe('30%');
    expect(formatShare(250)).toBe('2.5%');
    expect(formatShare(1005)).toBe('10.05%');
    expect(formatShare(0)).toBe('0%');
    expect(() => formatShare(-1)).toThrow(RangeError);
    expect(() => formatShare(1.5)).toThrow(RangeError);
  });
});
