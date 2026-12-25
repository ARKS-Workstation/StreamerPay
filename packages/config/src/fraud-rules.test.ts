import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { REFUND_RATE, TYPED_FAR } from './fraud-rules';
import { RETENTION_DAYS } from './retention';

const read = (file: string) =>
  readFileSync(
    fileURLToPath(new URL(`../../../content/legal/${file}`, import.meta.url)),
    'utf8',
  ).replaceAll(/ +/g, ' ');

describe('the fraud rules (P28)', () => {
  it('switch alerts off at the share of refunds that we promise', () => {
    const { percent, orders } = REFUND_RATE;
    expect(read('creator.md')).toContain(
      `when more than ${percent}% of its recent Orders were refunded, counted over at least its last ${orders} Orders`,
    );
    expect(read('privacy.md')).toContain(
      `More than ${percent}% refunds over the last ${orders} or more Orders with a Code`,
    );
  });

  it('look no further back than we keep what they need', () => {
    const { days, usualWeeks } = TYPED_FAR;
    const kept = days + 7 * usualWeeks;
    expect(kept).toBeLessThan(RETENTION_DAYS.orderNetworks);
    // Whether the streamer was live, which is noted for this rule alone.
    expect(read('privacy.md')).toMatch(
      new RegExp(`Whether you were live[^|]*typed in \\|[^\\n]*\\| ${kept} days \\|`),
    );
  });
});
