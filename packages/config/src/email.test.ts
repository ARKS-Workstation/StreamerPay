import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { SIGN_IN_CODE_SECONDS } from './email';
import { ROUTE_LIMITS } from './rate-limits';

const legal = (name: string) =>
  readFileSync(
    fileURLToPath(new URL(`../../../content/legal/${name}.md`, import.meta.url)),
    'utf8',
  );

describe('the sign-in code (plan 6.1 step 2, P5)', () => {
  const minutes = SIGN_IN_CODE_SECONDS / 60;

  it('works for as long as the legal texts say', () => {
    expect(legal('buyer')).toContain(
      `- (c) the code works once, and it expires after ${minutes} minutes;`,
    );
    const row = legal('privacy')
      .split('\n')
      .find((line) => line.startsWith('| Your 6-digit sign-in code, stored as a hash '));
    expect(row).toContain(`It works once, for ${minutes} minutes. We delete it within 1 day`);
  });

  it('is limited in how often it can be asked for and tried (Buyer Terms 4.2)', () => {
    expect(legal('buyer')).toContain('we limit how many codes you can ask for');
    expect(ROUTE_LIMITS['email_code.send'].ip.limit).toBe(10);
    expect(ROUTE_LIMITS['email_code.address'].account.limit).toBe(5);
    // Fewer than it takes to guess at a code: one try in 100,000 per quarter of an hour.
    expect(ROUTE_LIMITS['email_code.verify'].account.limit).toBeLessThanOrEqual(10);
  });
});
