import { describe, expect, it } from 'vitest';

import {
  E2_AFTER_E1_DAYS,
  SEQUENCE_STEPS,
  claudeEnvironmentSchema,
  companyIdentity,
  DEV_PUBLIC_ORIGIN,
  ourHosts,
  emailEnvironmentSchema,
  EnvironmentError,
  SESSION_POLICIES,
  TERMS_VERSION,
  baseEnvironmentSchema,
  buildsEnvironmentSchema,
  crashLogsEnvironmentSchema,
  gameTerms,
  licenceEnvironmentSchema,
  loadEnvironment,
  publicOrigin,
  releaseToolEnvironmentSchema,
  serviceEnvironmentSchema,
  snapshot,
  stripeEnvironmentSchema,
  stripeWebhookEnvironmentSchema,
  terms,
  twitchMonitoringEnvironmentSchema,
  twitchWebhookEnvironmentSchema,
  validateTerms,
} from './index';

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

  it('P21: E1 on day 0, E2 four days later, E3 never by date, within T31', () => {
    expect(Object.values(SEQUENCE_STEPS).map((s) => [s.step, s.dated])).toEqual([
      [1, true],
      [2, true],
      [3, false],
    ]);
    expect(Object.keys(SEQUENCE_STEPS)).toHaveLength(terms.pre_engagement_max_emails);
    expect(E2_AFTER_E1_DAYS).toBe(4);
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
    // The ledger's rule (M0 review): exactly 100% with a third share could post a cent over N.
    expect(() => validateTerms({ ...terms, boost_creator_bps: 9500 })).toThrow(
      /the split rates: rates could allocate more than N/,
    );
    expect(() =>
      validateTerms({ ...terms, boost_creator_bps: 10_000, platform_bps: 0, referral_bps: 0 }),
    ).not.toThrow();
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

  it('takes an empty value as unset: an optional setting is off, a required one missing', () => {
    // A secret declared in App Platform but not filled in arrives empty.
    const env = loadEnvironment(baseEnvironmentSchema, { ...valid, SENTRY_DSN: '', LOG_LEVEL: '' });
    expect(env.SENTRY_DSN).toBeUndefined();
    expect(env.LOG_LEVEL).toBe('info');
    expect(() => loadEnvironment(baseEnvironmentSchema, { ...valid, DATABASE_URL: '' })).toThrow(
      /DATABASE_URL is missing/,
    );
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

  it('needs an https PUBLIC_ORIGIN on staging and production, and falls back in development', () => {
    const problems = (source: Record<string, string>) => {
      try {
        loadEnvironment(serviceEnvironmentSchema, source);
        return [];
      } catch (error) {
        return (error as EnvironmentError).problems;
      }
    };
    expect(problems({ APP_ENV: 'production' })).toEqual(['PUBLIC_ORIGIN is missing']);
    expect(problems({ APP_ENV: 'staging', PUBLIC_ORIGIN: 'http://staging.example' })).toEqual([
      'PUBLIC_ORIGIN is malformed: must be https on staging and production',
    ]);
    expect(problems({ APP_ENV: 'production', PUBLIC_ORIGIN: 'https://shop.example/' })[0]).toMatch(
      /PUBLIC_ORIGIN is malformed: an origin/,
    );
    expect(problems({ APP_ENV: 'production', PUBLIC_ORIGIN: 'https://shop.example' })).toEqual([]);
    // A value that is not a URL at all is named, never echoed, and never crashes start-up.
    for (const value of ['streamerpay.com', 'ftp://shop.example']) {
      const named = problems({ APP_ENV: 'development', PUBLIC_ORIGIN: value });
      expect(named.length).toBeGreaterThan(0);
      expect(named.every((problem) => problem.startsWith('PUBLIC_ORIGIN is malformed'))).toBe(true);
      expect(named.join(' ')).not.toContain(value);
    }
    // Empty is unset: missing where it is required, the dev server's origin elsewhere.
    expect(problems({ APP_ENV: 'production', PUBLIC_ORIGIN: '' })).toEqual([
      'PUBLIC_ORIGIN is missing',
    ]);
    expect(problems({ APP_ENV: 'development', PUBLIC_ORIGIN: '' })).toEqual([]);
    // Not an object at all: a validation failure, never a crash.
    expect(serviceEnvironmentSchema.safeParse(undefined).success).toBe(false);
    expect(baseEnvironmentSchema.safeParse(null).success).toBe(false);
    // The staging and production rule is reported alongside every other problem.
    expect(problems({ APP_ENV: 'production', LOG_LEVEL: 'loud' })).toEqual([
      expect.stringMatching(/^LOG_LEVEL is malformed/),
      'PUBLIC_ORIGIN is missing',
    ]);
    const dev = loadEnvironment(serviceEnvironmentSchema, { APP_ENV: 'development' });
    expect(publicOrigin(dev)).toBe(DEV_PUBLIC_ORIGIN);
    // The rule carries into every app's extended schema.
    expect(() =>
      loadEnvironment(baseEnvironmentSchema, { ...valid, APP_ENV: 'production' }),
    ).toThrow(/PUBLIC_ORIGIN is missing/);
  });

  it('knows our hosts: PUBLIC_ORIGIN’s, and any others we name (plan 10.2)', () => {
    const hosts = (source: Record<string, string>) =>
      ourHosts(loadEnvironment(serviceEnvironmentSchema, { APP_ENV: 'staging', ...source }));
    const PUBLIC_ORIGIN = 'https://www.shop.example';
    expect(hosts({ PUBLIC_ORIGIN })).toEqual(['shop.example']);
    expect(hosts({ PUBLIC_ORIGIN, OUR_HOSTS: '' })).toEqual(['shop.example']);
    const OUR_HOSTS = 'shop.gg, Play.Example,shop.example,xn--e1afmkfd.xn--p1ai';
    expect(hosts({ PUBLIC_ORIGIN, OUR_HOSTS })).toEqual([
      'shop.example',
      'shop.gg',
      'play.example',
      'xn--e1afmkfd.xn--p1ai',
    ]);
    // The dev server's, with its port.
    expect(hosts({ APP_ENV: 'development' })).toEqual(['localhost:3000']);
    for (const wrong of [
      'https://shop.gg',
      'shop.gg/',
      'shop.gg:443',
      'shop.gg,',
      'shop.gg play.example',
      // A whole top level, everything, and an address are nobody's own.
      'com',
      '*',
      '*.shop.gg',
      '.shop.gg',
      '127.0.0.1',
      `${'a.'.repeat(126)}gg`,
    ]) {
      expect(() => hosts({ PUBLIC_ORIGIN, OUR_HOSTS: wrong }), wrong).toThrow(
        /OUR_HOSTS is malformed: host names separated by commas/,
      );
    }
  });
});

describe('the licence signing key (plan 8.3)', () => {
  const problems = (source: Record<string, string>) => {
    try {
      loadEnvironment(licenceEnvironmentSchema, source);
      return [];
    } catch (error) {
      return (error as EnvironmentError).problems;
    }
  };

  it('may be missing, or empty as App Platform sends it before the key ceremony', () => {
    for (const APP_ENV of ['development', 'test', 'staging', 'production']) {
      expect(problems({ APP_ENV })).toEqual([]);
      expect(problems({ APP_ENV, LICENCE_SIGNING_KEY: '' })).toEqual([]);
    }
  });

  it('has the form the key tool prints, and is never echoed', () => {
    // The start of a key, as someone could cut it short while copying.
    const body = Buffer.from('not a real key, only its shape').toString('base64');
    expect(
      problems({ APP_ENV: 'production', LICENCE_SIGNING_KEY: `licence-1a2b3c4d5e6f:${body}` }),
    ).toEqual([]);
    for (const value of [body, `licence-1a2b3c4d5e6f:${body}\n`, `licence key:${body}`, 'x:']) {
      const [problem, ...rest] = problems({ APP_ENV: 'production', LICENCE_SIGNING_KEY: value });
      expect(rest).toEqual([]);
      expect(problem).toMatch(/^LICENCE_SIGNING_KEY is malformed: a licence key as/);
      expect(problem).not.toContain(body);
    }
  });
});

describe('session limits (plan 3.4 Auth)', () => {
  it('ends every session by its absolute limit, and console sessions soonest', () => {
    for (const policy of Object.values(SESSION_POLICIES)) {
      expect(policy.idleSeconds).toBeGreaterThan(0);
      expect(policy.idleSeconds).toBeLessThanOrEqual(policy.absoluteSeconds);
    }
    const longest = Math.max(...Object.values(SESSION_POLICIES).map((p) => p.absoluteSeconds));
    expect(SESSION_POLICIES.passkey.absoluteSeconds).toBeLessThan(longest);
    expect(SESSION_POLICIES.passkey.idleSeconds).toBeLessThanOrEqual(3600);
  });
});

describe('the Claude API key (plan 11.3, T30)', () => {
  it('is optional, and nothing else passes for one', () => {
    const key = `sk-ant-api03-${'x'.repeat(40)}`;
    expect(loadEnvironment(claudeEnvironmentSchema, { ANTHROPIC_API_KEY: key })).toEqual({
      ANTHROPIC_API_KEY: key,
    });
    expect(loadEnvironment(claudeEnvironmentSchema, {})).toEqual({});
    expect(loadEnvironment(claudeEnvironmentSchema, { ANTHROPIC_API_KEY: '' })).toEqual({});
    for (const other of ['sk-proj-123456789012345678901234', 'sk-ant-short', `${key}\n`]) {
      expect(() => loadEnvironment(claudeEnvironmentSchema, { ANTHROPIC_API_KEY: other })).toThrow(
        /ANTHROPIC_API_KEY is malformed: a Claude API key$/,
      );
    }
  });
});

describe('where the Claude API is (plan 11.3, 14.1)', () => {
  it('is its own address, but for the UI checks’ stand-in', () => {
    const env = { ANTHROPIC_API_ORIGIN: 'http://localhost:3156' };
    for (const APP_ENV of ['development', 'test']) {
      expect(loadEnvironment(claudeEnvironmentSchema, { APP_ENV, ...env })).toMatchObject(env);
    }
    for (const at of [{ APP_ENV: 'staging' }, { APP_ENV: 'production' }, {}]) {
      expect(() => loadEnvironment(claudeEnvironmentSchema, { ...at, ...env })).toThrow(
        /ANTHROPIC_API_ORIGIN .*allowed only in development and tests/,
      );
    }
  });
});

describe('email settings (plan 3.7)', () => {
  const valid = {
    COMPANY_LEGAL_NAME: 'StreamerPay Games AB',
    COMPANY_POSTAL_ADDRESS: 'Storgatan 1, 111 22 Stockholm, Sweden',
    COMPANY_CONTACT_EMAIL: 'hello@streamerpay.example',
    EMAIL_FROM_TRANSACTIONAL: 'StreamerPay <hello@mail.streamerpay.example>',
    EMAIL_FROM_LEAD: 'StreamerPay <hello@news.streamerpay.example>',
  };

  it('reads the company identity and one sender per stream', () => {
    const env = loadEnvironment(emailEnvironmentSchema, valid);
    expect(companyIdentity(env)).toEqual({
      legalName: 'StreamerPay Games AB',
      postalAddress: 'Storgatan 1, 111 22 Stockholm, Sweden',
    });
    expect(env.RESEND_API_KEY).toBeUndefined();
  });

  it('needs the two streams on different subdomains, and well-formed values', () => {
    const problems = (source: Record<string, string>) => {
      try {
        loadEnvironment(emailEnvironmentSchema, source);
        return [];
      } catch (error) {
        return (error as EnvironmentError).problems;
      }
    };
    expect(
      problems({ ...valid, EMAIL_FROM_LEAD: 'StreamerPay <news@mail.streamerpay.example>' }),
    ).toEqual([
      'EMAIL_FROM_LEAD is malformed: must use a different subdomain from EMAIL_FROM_TRANSACTIONAL',
    ]);
    expect(problems({ ...valid, EMAIL_FROM_LEAD: 'hello@news.streamerpay.example' })[0]).toMatch(
      /EMAIL_FROM_LEAD is malformed/,
    );
    expect(problems({ ...valid, COMPANY_POSTAL_ADDRESS: 'Storgatan 1\nStockholm' })[0]).toMatch(
      /COMPANY_POSTAL_ADDRESS is malformed/,
    );
    expect(problems({ ...valid, RESEND_API_KEY: 'sk_live_wrong' })[0]).toMatch(
      /RESEND_API_KEY is malformed/,
    );
    // A display name with @ (or any other RFC 5322 special) cannot hide a same-subdomain sender.
    expect(
      problems({
        ...valid,
        EMAIL_FROM_LEAD: 'News @ StreamerPay <news@mail.streamerpay.example>',
      })[0],
    ).toMatch(/EMAIL_FROM_LEAD is malformed/);
    expect(
      problems({
        ...valid,
        EMAIL_FROM_LEAD: 'StreamerPay, News <news@news.streamerpay.example>',
      })[0],
    ).toMatch(/EMAIL_FROM_LEAD is malformed/);
    // The address reads as the plain-text part will show it.
    expect(
      loadEnvironment(emailEnvironmentSchema, {
        ...valid,
        COMPANY_POSTAL_ADDRESS: 'Storgatan 1,  111 22\tStockholm, Sweden',
      }).COMPANY_POSTAL_ADDRESS,
    ).toBe('Storgatan 1, 111 22 Stockholm, Sweden');
    const { COMPANY_LEGAL_NAME: _omit, ...missing } = valid;
    expect(problems(missing)).toEqual(['COMPANY_LEGAL_NAME is missing']);
    // A receipt tells buyers where to write.
    const { COMPANY_CONTACT_EMAIL: _none, ...unreachable } = valid;
    expect(problems(unreachable)).toEqual(['COMPANY_CONTACT_EMAIL is missing']);
    expect(
      problems({ ...valid, COMPANY_CONTACT_EMAIL: 'StreamerPay <hello@x.example>' })[0],
    ).toMatch(/COMPANY_CONTACT_EMAIL is malformed/);
  });
});

describe('Twitch monitoring settings (plan 10.1)', () => {
  const secret = 'x'.repeat(32);
  const credentials = { TWITCH_CLIENT_ID: 'clientid123456', TWITCH_CLIENT_SECRET: 's'.repeat(30) };
  const problems = (
    schema: typeof twitchWebhookEnvironmentSchema | typeof twitchMonitoringEnvironmentSchema,
    source: Record<string, string>,
  ) => {
    try {
      loadEnvironment(schema, source);
      return [];
    } catch (error) {
      return (error as EnvironmentError).problems;
    }
  };

  it('needs the EventSub secret in production, in the api and in the worker', () => {
    expect(problems(twitchWebhookEnvironmentSchema, { APP_ENV: 'production' })).toEqual([
      'TWITCH_EVENTSUB_SECRET is missing',
    ]);
    expect(
      problems(twitchWebhookEnvironmentSchema, {
        APP_ENV: 'production',
        TWITCH_EVENTSUB_SECRET: secret,
      }),
    ).toEqual([]);
    expect(problems(twitchMonitoringEnvironmentSchema, { APP_ENV: 'production' })).toEqual([
      'TWITCH_CLIENT_ID is missing',
      'TWITCH_EVENTSUB_SECRET is missing',
    ]);
    const whole = { APP_ENV: 'production', ...credentials, TWITCH_EVENTSUB_SECRET: secret };
    expect(problems(twitchMonitoringEnvironmentSchema, whole)).toEqual([]);
    // The sign-in's own rules hold here too: no stand-in for Twitch in production.
    expect(
      problems(twitchMonitoringEnvironmentSchema, {
        ...whole,
        TWITCH_API_ORIGIN: 'http://localhost:3150',
      })[0],
    ).toMatch(/TWITCH_API_ORIGIN is malformed: not allowed in production/);
  });

  it('leaves monitoring off elsewhere, whatever part of it is set', () => {
    const parts: Record<string, string>[] = [{}, credentials, { TWITCH_EVENTSUB_SECRET: secret }];
    for (const APP_ENV of ['development', 'test', 'staging']) {
      for (const part of parts) {
        expect(problems(twitchMonitoringEnvironmentSchema, { APP_ENV, ...part })).toEqual([]);
      }
      expect(problems(twitchWebhookEnvironmentSchema, { APP_ENV })).toEqual([]);
    }
  });

  it('takes a secret Twitch takes, long enough to be one, and never echoes it', () => {
    for (const value of ['short', 'x'.repeat(31), 'x'.repeat(101), `${'x'.repeat(40)} y`]) {
      const [problem, ...rest] = problems(twitchWebhookEnvironmentSchema, {
        APP_ENV: 'staging',
        TWITCH_EVENTSUB_SECRET: value,
      });
      expect(rest).toEqual([]);
      expect(problem).toMatch(/^TWITCH_EVENTSUB_SECRET is malformed: 32 to 100 ASCII/);
      expect(problem).not.toContain(value);
    }
  });
});

describe('Stripe settings (plan 3.1, 6.1)', () => {
  // Made up here, so that no key-like text stands in the repository.
  const key = (kind: 'sk' | 'rk', mode: 'test' | 'live') => [kind, mode, 'a1'.repeat(12)].join('_');
  const problems = (source: Record<string, string>) => {
    try {
      loadEnvironment(stripeEnvironmentSchema, source);
      return [];
    } catch (error) {
      return (error as EnvironmentError).problems;
    }
  };

  it('is optional everywhere, since the store opens after the site', () => {
    for (const APP_ENV of ['development', 'test', 'staging', 'production']) {
      expect(problems({ APP_ENV })).toEqual([]);
      expect(problems({ APP_ENV, STRIPE_SECRET_KEY: '' })).toEqual([]);
    }
    expect(loadEnvironment(stripeWebhookEnvironmentSchema, {})).toEqual({});
  });

  it('takes a live key in production and a test key everywhere else', () => {
    for (const kind of ['sk', 'rk'] as const) {
      const [test, live] = [key(kind, 'test'), key(kind, 'live')];
      expect(problems({ APP_ENV: 'production', STRIPE_SECRET_KEY: live })).toEqual([]);
      expect(problems({ APP_ENV: 'production', STRIPE_SECRET_KEY: test })).toEqual([
        'STRIPE_SECRET_KEY is malformed: a test key, which takes no money',
      ]);
      for (const APP_ENV of ['development', 'test', 'staging']) {
        expect(problems({ APP_ENV, STRIPE_SECRET_KEY: test })).toEqual([]);
        expect(problems({ APP_ENV, STRIPE_SECRET_KEY: live })).toEqual([
          'STRIPE_SECRET_KEY is malformed: a live key, which charges real cards',
        ]);
      }
    }
  });

  it('refuses the stand-in in production, and anything that is no key', () => {
    const STRIPE_API_ORIGIN = 'http://127.0.0.1:3755';
    expect(problems({ APP_ENV: 'test', STRIPE_API_ORIGIN })).toEqual([]);
    expect(problems({ APP_ENV: 'production', STRIPE_API_ORIGIN })).toEqual([
      'STRIPE_API_ORIGIN is malformed: not allowed in production',
    ]);
    // A publishable key and a webhook secret are the usual mix-ups. No message repeats the value.
    for (const value of [`pk_test_${'a'.repeat(24)}`, `whsec_${'a'.repeat(24)}`, 'sk_test_short']) {
      const [problem, ...rest] = problems({ APP_ENV: 'staging', STRIPE_SECRET_KEY: value });
      expect(rest).toEqual([]);
      expect(problem).toBe('STRIPE_SECRET_KEY is malformed: a Stripe secret or restricted key');
    }
  });

  it('knows the secret of our endpoint by its form', () => {
    const secret = `whsec_${'b2'.repeat(12)}`;
    expect(
      loadEnvironment(stripeWebhookEnvironmentSchema, { STRIPE_WEBHOOK_SECRET: secret }),
    ).toEqual({ STRIPE_WEBHOOK_SECRET: secret });
    expect(() =>
      loadEnvironment(stripeWebhookEnvironmentSchema, { STRIPE_WEBHOOK_SECRET: key('sk', 'test') }),
    ).toThrow(
      /^Missing or malformed .*\n- STRIPE_WEBHOOK_SECRET is malformed: the signing secret of/,
    );
  });
});

describe('the settings of release-cli (plan 8.4)', () => {
  const bucket = {
    SPACES_ENDPOINT: 'https://ams3.digitaloceanspaces.com',
    BUILDS_BUCKET: 'sp-builds',
    BUILDS_ACCESS_KEY_ID: 'A'.repeat(20),
    BUILDS_SECRET_KEY: 's'.repeat(43),
  };
  const load = (env: Record<string, string>) => loadEnvironment(releaseToolEnvironmentSchema, env);
  const problems = (env: Record<string, string>): string[] => {
    try {
      load(env);
      return [];
    } catch (error) {
      expect(String(error)).not.toContain(bucket.BUILDS_SECRET_KEY);
      return (error as EnvironmentError).problems.map((line) => line.split(' ')[0] ?? '');
    }
  };

  it('need the site, and the whole bucket with a key that writes to it', () => {
    const PUBLIC_ORIGIN = 'https://streamerpay.example';
    expect(load({ PUBLIC_ORIGIN, ...bucket })).toMatchObject({
      ...bucket,
      SPACES_REGION: 'us-east-1',
    });
    expect(problems({})).toEqual(['PUBLIC_ORIGIN']);
    expect(problems({ PUBLIC_ORIGIN })).toEqual(Object.keys(bucket));
    for (const name of Object.keys(bucket)) {
      expect(problems({ PUBLIC_ORIGIN, ...bucket, [name]: '' })).toEqual([name]);
    }
  });

  it('send a release token only over https, or to this computer', () => {
    for (const origin of ['http://streamerpay.example', 'http://localhost.evil.example']) {
      expect(problems({ PUBLIC_ORIGIN: origin, ...bucket })).toEqual(['PUBLIC_ORIGIN']);
    }
    for (const origin of [
      'nonsense',
      'https://streamerpay.example/',
      'ftp://streamerpay.example',
    ]) {
      expect(problems({ PUBLIC_ORIGIN: origin, ...bucket })).toContain('PUBLIC_ORIGIN');
    }
    for (const origin of ['http://localhost:3000', 'http://127.0.0.1:3400', 'http://[::1]:3000']) {
      expect(problems({ PUBLIC_ORIGIN: origin, ...bucket })).toEqual([]);
    }
  });

  it('take a folder for a bucket only with a site on this computer, and never both', () => {
    const LOCAL_STORAGE_DIR = '/tmp/storage';
    const local = 'http://localhost:3000';
    expect(problems({ PUBLIC_ORIGIN: local, LOCAL_STORAGE_DIR })).toEqual([]);
    expect(problems({ PUBLIC_ORIGIN: 'https://streamerpay.example', LOCAL_STORAGE_DIR })).toEqual([
      'LOCAL_STORAGE_DIR',
    ]);
    expect(problems({ PUBLIC_ORIGIN: local, LOCAL_STORAGE_DIR, ...bucket })).toEqual([
      'BUILDS_BUCKET',
    ]);
  });
});

describe.each([
  ['BUILDS', 'the builds bucket of a service (plan 6.5, 8.4)', buildsEnvironmentSchema],
  ['CRASH_LOGS', 'the crash logs bucket of the api (plan 8.2)', crashLogsEnvironmentSchema],
] as const)('%s_*, %s', (name, _what, schema) => {
  const [bucket, id, secret] = [`${name}_BUCKET`, `${name}_ACCESS_KEY_ID`, `${name}_SECRET_KEY`];
  const env = {
    APP_ENV: 'production',
    SPACES_ENDPOINT: 'https://ams3.digitaloceanspaces.com',
    [bucket]: 'sp-bucket',
    [id]: 'A'.repeat(20),
    [secret]: 's'.repeat(43),
  };
  const load = (change: Record<string, string>) => loadEnvironment(schema, { ...env, ...change });

  it('is off until it has a key, and then whole', () => {
    expect(load({})).toMatchObject({ ...env, SPACES_REGION: 'us-east-1' });
    expect(load({ [id]: '', [secret]: '' })).toMatchObject({ [bucket]: 'sp-bucket' });
    expect(loadEnvironment(schema, { APP_ENV: 'production' })).toEqual({
      APP_ENV: 'production',
      SPACES_REGION: 'us-east-1',
    });
    for (const missing of ['SPACES_ENDPOINT', bucket, id, secret]) {
      expect(() => load({ [missing]: '' })).toThrow(new RegExp(`:\\n- ${missing} is missing$`));
    }
  });
});
