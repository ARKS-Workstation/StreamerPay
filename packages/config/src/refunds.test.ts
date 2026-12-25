import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { REFUND_REVIEW_DAYS } from './founder-queue';
import {
  REFUND_BANK_DAYS,
  REFUND_PERSON_DAYS,
  REFUND_RULES,
  WITHDRAWAL_COUNTRIES,
  WITHDRAWAL_DAYS,
} from './refunds';

const legal = (name: string) =>
  readFileSync(
    fileURLToPath(new URL(`../../../content/legal/${name}.md`, import.meta.url)),
    'utf8',
  );
/** The text of one clause, such as 3.4. */
const clause = (text: string, number: string) =>
  text.split('\n').find((line) => line.startsWith(`**${number}** `)) ?? '';

describe('the numbers of the refund rules (plan 6.6, P29)', () => {
  const policy = legal('refund-policy');

  it('are the ones the Refund Policy promises', () => {
    const { syncedWithinHours, reviewAfterHours, openDays, playAfterAskingMinutes } = REFUND_RULES;
    const { secondLookDays } = REFUND_RULES;
    expect(policy).toContain(
      `every device with a licence for offline play has been in contact with us in the last ${syncedWithinHours} hours`,
    );
    expect(clause(policy, '6.3')).toContain(
      `still missing your playtime ${reviewAfterHours} hours after you first asked`,
    );
    expect(clause(policy, '3.4')).toContain(`stays open for ${openDays} days. Then it ends`);
    expect(clause(policy, '4.7')).toContain(`up to ${playAfterAskingMinutes / 60} more hours`);
    expect(clause(policy, '8.8')).toContain(`answers within ${secondLookDays} days`);
  });

  it('are the days in which a person decides, and in which the money arrives', () => {
    expect(clause(policy, '8.3')).toContain(`We decide within ${REFUND_REVIEW_DAYS} days`);
    expect(clause(policy, '8.5')).toContain(`our answer within ${REFUND_PERSON_DAYS} days`);
    const { from, to } = REFUND_BANK_DAYS;
    expect(clause(policy, '9.5')).toContain(`Banks usually take ${from} to ${to} days`);
  });

  it('give the days to withdraw that the law and our wording give', () => {
    expect(WITHDRAWAL_DAYS).toBe(14);
    expect(clause(legal('withdrawal'), '5.1')).toContain(`within ${WITHDRAWAL_DAYS} days`);
    expect(clause(policy, '10.1')).toContain(`the law gives you ${WITHDRAWAL_DAYS} days`);
  });

  it('give them to buyers in the EU and the UK, and nobody else', () => {
    const name = new Intl.DisplayNames('en', { type: 'region' });
    const places = [...WITHDRAWAL_COUNTRIES].map((code) => name.of(code)).sort();
    expect(places).toEqual(
      [
        ...['Austria', 'Belgium', 'Bulgaria', 'Croatia', 'Cyprus', 'Czechia', 'Denmark'],
        ...['Estonia', 'Finland', 'France', 'Germany', 'Greece', 'Hungary', 'Ireland', 'Italy'],
        ...['Latvia', 'Lithuania', 'Luxembourg', 'Malta', 'Netherlands', 'Poland', 'Portugal'],
        ...['Romania', 'Slovakia', 'Slovenia', 'Spain', 'Sweden'],
        // Parts of Finland and of France.
        'Åland Islands',
        ...['French Guiana', 'Guadeloupe', 'Martinique', 'Mayotte', 'Réunion', 'St. Martin'],
        'United Kingdom',
      ].sort(),
    );
  });
});
