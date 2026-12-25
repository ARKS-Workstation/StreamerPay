import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { SIGN_IN_CODE_SECONDS, SIGN_IN_CODE_TRIES } from './email';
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
    // What can be guessed at an address in a quarter of an hour: 15 in a million.
    const guesses = ROUTE_LIMITS['email_code.address'].account.limit * SIGN_IN_CODE_TRIES;
    expect(guesses).toBeLessThanOrEqual(15);
    // By the codes alone: a limit on tries at an address keeps its owner out (M2 review).
    expect(ROUTE_LIMITS['email_code.verify']).not.toHaveProperty('account');
  });
});
