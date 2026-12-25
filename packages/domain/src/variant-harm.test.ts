import { VARIANT_HARM } from '@sp/config';
import { describe, expect, it } from 'vitest';

import { variantHarms, type VariantResults } from './variant-harm';

const results = (sends: number, harmed = 0, paused = 0): VariantResults => ({
  sends,
  harmed,
  paused,
});

describe('when a wording does harm (plan 11.6, P25)', () => {
  it('is more than twice the share of the step’s other wordings, not just twice', () => {
    expect(variantHarms(results(100, 4), results(100, 2))).toEqual([]);
    expect(variantHarms(results(100, 5), results(100, 2))).toEqual(['harmed']);
    // Shares, whatever the numbers they are made of.
    expect(variantHarms(results(50, 2), results(200, 4))).toEqual([]);
    expect(variantHarms(results(50, 3), results(200, 5))).toEqual(['harmed']);
    // Nobody left after the others: two are more than twice none.
    expect(variantHarms(results(30, 2), results(30))).toEqual(['harmed']);
    expect(variantHarms(results(30), results(30))).toEqual([]);
    // The better one of two is never reported.
    expect(variantHarms(results(100, 2), results(100, 5))).toEqual([]);
  });

  it('holds pauses against it by themselves', () => {
    expect(variantHarms(results(40, 0, 3), results(40, 0, 1))).toEqual(['paused']);
    expect(variantHarms(results(40, 3, 3), results(40, 1, 1))).toEqual(['harmed', 'paused']);
    // Two of each are twice as many as one of each, and no more when they are added up.
    expect(variantHarms(results(40, 2, 2), results(40, 1, 1))).toEqual([]);
  });

  it('says nothing before both have 30 emails, nor for the only wording of a step', () => {
    expect(variantHarms(results(29, 29, 29), results(500))).toEqual([]);
    expect(variantHarms(results(500, 500, 500), results(29))).toEqual([]);
    expect(variantHarms(results(500, 500, 500), results(0))).toEqual([]);
  });

  it('takes one person for harm only where the average of the whole step does', () => {
    // 1 of 30 is just twice 1 of 60, and more than twice 1 of 90.
    expect(variantHarms(results(30, 1), results(30))).toEqual([]);
    expect(variantHarms(results(30, 1), results(60))).toEqual(['harmed']);
    expect(variantHarms(results(30, 1), results(60, 1))).toEqual([]);
    // The step's main wording is not reported for one person because a new one has lost nobody yet.
    expect(variantHarms(results(500, 1), results(30))).toEqual([]);
  });

  it('reports whatever passes twice the average of the whole step, as the plan has it', () => {
    let passed = 0;
    for (const sends of [30, 31, 50, 90]) {
      for (const theirs of [0, 10, 30, 45, 60, 180, 400]) {
        for (let harmed = 0; harmed <= sends; harmed += 1) {
          for (const left of [0, 1, 2, 5, 10]) {
            if (left > theirs) continue;
            // Both sides times the emails of either, so that no rounding decides.
            const share = harmed * (sends + theirs);
            if (share <= VARIANT_HARM.times * (harmed + left) * sends) continue;
            passed += 1;
            expect(variantHarms(results(sends, harmed), results(theirs, left))).toEqual(['harmed']);
          }
        }
      }
    }
    expect(passed).toBeGreaterThan(200);
  });
});
