import { describe, expect, it } from 'vitest';

import {
  EnvironmentError,
  TERMS_VERSION,
  baseEnvironmentSchema,
  gameTerms,
  loadEnvironment,
  snapshot,
  terms,
  validateTerms,
} from './index.js';

describe('agreed terms (plan section 2)', () => {
  it('T5: game list prices, with cozy and SZR as placeholders', () => {
    expect(gameTerms('horror').list_price_cents).toBe(2999);
    expect(gameTerms('horror').price_is_placeholder).toBe(false);
    expect(gameTerms('cozy').list_price_cents).toBe(999);
    expect(gameTerms('cozy').price_is_placeholder).toBe(true);
    expect(gameTerms('szr').list_price_cents).toBe(1299);
    expect(gameTerms('szr').price_is_placeholder).toBe(true);
  });

  it('T9: a creator code takes 10% off', () => {
    expect(terms.code_discount_bps).toBe(1000);
  });

  it('T16-T18: split, referral share and launch boost', () => {
    expect(terms.creator_bps).toBe(3000);
    expect(terms.platform_bps).toBe(500);
    expect(terms.referral_bps).toBe(500);
    expect(terms.boost_sales).toBe(5);
    expect(terms.boost_creator_bps).toBe(5000);
  });

  it('T22: 14-day window and 120 minutes of playtime for every game', () => {
    for (const slug of ['horror', 'cozy', 'szr']) {
      expect(gameTerms(slug).refund_window_days).toBe(14);
      expect(gameTerms(slug).refund_max_play_minutes).toBe(120);
    }
  });

  it('T25-T26: payout minimums and the first-payout safety rule', () => {
    expect(terms.first_payout_min_cents).toBe(2500);
    expect(terms.first_payout_min_age_days).toBe(30);
    expect(terms.first_payout_min_buyers).toBe(3);
    expect(terms.payout_min_cents).toBe(5000);
  });

  it('T30-T32 and T34: model, email caps and learning settings', () => {
    expect(terms.ai_model).toBe('claude-opus-5-5');
    expect(terms.pre_engagement_max_emails).toBe(3);
    expect(terms.nudge_min_gap_days).toBe(14);
    expect(terms.max_variants_per_step).toBe(3);
    expect(terms.fast_signal_hours).toBe(72);
  });

  it('T42, T48 and T60: recap cap, referral correction window and heartbeat', () => {
    expect(terms.recap_max_per_day).toBe(1);
    expect(terms.referral_correction_days).toBe(30);
    expect(terms.heartbeat_seconds).toBe(60);
  });

  it('cannot be changed at run time', () => {
    expect(Object.isFrozen(terms)).toBe(true);
    expect(Object.isFrozen(terms.games[0])).toBe(true);
    expect(() => {
      (terms as { creator_bps: number }).creator_bps = 9000;
    }).toThrow(TypeError);
  });

  it('rejects inconsistent terms', () => {
    expect(() => validateTerms({ ...terms, creator_bps: 9600 })).toThrow(/exceeds 100%/);
    expect(() => validateTerms({ ...terms, boost_creator_bps: 2000 })).toThrow(/below creator_bps/);
    expect(() => validateTerms({ ...terms, code_discount_bps: 1.5 })).toThrow(/code_discount_bps/);
    expect(() => validateTerms({ ...terms, games: [...terms.games, terms.games[0]] })).toThrow(
      /unique/,
    );
  });

  it('snapshot() returns the frozen values an order stores', () => {
    const snap = snapshot('horror');
    expect(snap).toEqual({
      terms_version: TERMS_VERSION,
      game: 'horror',
      list_price_cents: 2999,
      code_discount_bps: 1000,
      creator_bps: 3000,
      platform_bps: 500,
      referral_bps: 500,
      boost_creator_bps: 5000,
      boost_sales: 5,
      refund_window_days: 14,
      refund_max_play_minutes: 120,
    });
    expect(Object.isFrozen(snap)).toBe(true);
    expect(() => snapshot('unknown-game')).toThrow(/Unknown game/);
  });
});

describe('environment', () => {
  const valid = {
    APP_ENV: 'test',
    DATABASE_URL: 'postgres://app:secret@127.0.0.1:5432/streamerpay',
  };

  it('loads valid settings and applies defaults', () => {
    const env = loadEnvironment(baseEnvironmentSchema, valid);
    expect(env.APP_ENV).toBe('test');
    expect(env.LOG_LEVEL).toBe('info');
  });

  it('stops start-up when a variable is missing', () => {
    expect(() => loadEnvironment(baseEnvironmentSchema, { APP_ENV: 'test' })).toThrow(
      EnvironmentError,
    );
    try {
      loadEnvironment(baseEnvironmentSchema, { APP_ENV: 'test' });
    } catch (error) {
      expect((error as EnvironmentError).problems).toEqual(['DATABASE_URL is missing']);
    }
  });

  it('stops start-up when a variable is malformed, without echoing its value', () => {
    const attempt = () =>
      loadEnvironment(baseEnvironmentSchema, {
        ...valid,
        DATABASE_URL: 'mysql://app:hunter2@host/db',
        APP_ENV: 'prod',
      });
    expect(attempt).toThrow(EnvironmentError);
    try {
      attempt();
    } catch (error) {
      const message = (error as EnvironmentError).message;
      expect(message).toMatch(/DATABASE_URL is malformed/);
      expect(message).toMatch(/APP_ENV is malformed/);
      expect(message).not.toContain('hunter2');
    }
  });
});
