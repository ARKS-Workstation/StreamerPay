import { checkDraft } from '@sp/emails';
import { copyProblems } from '@sp/ui';
import { describe, expect, it } from 'vitest';

import {
  INVITE_PITCH,
  INVITED_PITCH,
  invitedPitch,
  invitePitch,
  MONEY_PITCH,
  moneyPitch,
} from './storefront/pitch';

/** The storefront's money pitch (design 9.4, T20, plan 11.5). */
describe('the storefront pitch', () => {
  it('says the share with its qualifier and the horror example, every figure from config', () => {
    expect(moneyPitch()).toBe(
      'Get 30% of each sale after sales tax and card fees. On our horror game that’s about $7.62 a copy. Free to join.',
    );
  });

  it('says what an invite pays, and to whom, in the words of the design (7.2, 9.4)', () => {
    expect(invitePitch()).toBe(
      'When someone buys with their code, we pay you 5% of that sale after sales tax and card fees. It never comes out of what they earn.',
    );
    expect(invitedPitch()).toBe(
      'Stream our games, get 30% of each sale after sales tax and card fees.',
    );
  });

  it('holds no figure of its own: each one is a slot the terms fill', () => {
    for (const template of [MONEY_PITCH, INVITE_PITCH, INVITED_PITCH]) {
      expect(checkDraft(template, { ourHosts: ['streamerpay.example'] }), template).toEqual([]);
    }
    for (const said of [moneyPitch(), invitePitch(), invitedPitch()]) {
      expect(copyProblems(said), said).toEqual([]);
    }
  });
});
