import { describe, expect, it } from 'vitest';

import {
  COUNTRIES,
  IBAN_COUNTRIES,
  IBAN_NOT_ALWAYS,
  NO_PAYOUT_COUNTRIES,
  US_ACCOUNT_COUNTRIES,
} from './payout-countries';

describe('where streamers can be paid (plan 7.4)', () => {
  it('has every country once, under a code that has a name', () => {
    expect(new Set(COUNTRIES).size).toBe(COUNTRIES.length);
    const name = new Intl.DisplayNames('en', { type: 'region', fallback: 'none' });
    for (const code of COUNTRIES) expect(name.of(code), code).toBeDefined();
    expect(COUNTRIES).toHaveLength(244);
  });

  it('knows how an account is named only for countries that are in the list', () => {
    for (const set of [IBAN_COUNTRIES, US_ACCOUNT_COUNTRIES, NO_PAYOUT_COUNTRIES]) {
      for (const code of set) expect(COUNTRIES, code).toContain(code);
    }
    for (const code of US_ACCOUNT_COUNTRIES) expect(IBAN_COUNTRIES.has(code), code).toBe(false);
    for (const code of IBAN_NOT_ALWAYS) expect(IBAN_COUNTRIES.has(code), code).toBe(true);
  });
});
