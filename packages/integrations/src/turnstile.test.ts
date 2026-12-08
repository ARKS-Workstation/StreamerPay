import { describe, expect, it, vi } from 'vitest';

import {
  TURNSTILE_SITEVERIFY_URL,
  TURNSTILE_TEST_SECRETS,
  turnstileSecret,
  verifyTurnstile,
} from './turnstile';

const answering = (answer: unknown, status = 200) =>
  vi.fn(
    async () =>
      new Response(JSON.stringify(answer), {
        status,
        headers: { 'content-type': 'application/json' },
      }),
  );

describe('Turnstile (plan 3.10)', () => {
  it('passes a token Cloudflare accepts, sending the secret, token and client IP', async () => {
    const fetch = answering({
      success: true,
      hostname: 'streamerpay.example',
      action: 'notify_me',
      'error-codes': [],
    });
    const result = await verifyTurnstile('token-1', {
      secret: 'secret-value',
      remoteIp: '203.0.113.7',
      expectedAction: 'notify_me',
      expectedHostname: 'streamerpay.example',
      fetch,
    });
    expect(result).toEqual({ success: true, hostname: 'streamerpay.example', action: 'notify_me' });
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(TURNSTILE_SITEVERIFY_URL);
    const sent = new URLSearchParams(init.body as URLSearchParams);
    expect(Object.fromEntries(sent)).toEqual({
      secret: 'secret-value',
      response: 'token-1',
      remoteip: '203.0.113.7',
    });
  });

  it('fails an invalid token, an already-spent one, and one minted for another site or action', async () => {
    expect(
      await verifyTurnstile('bad', {
        secret: 's',
        fetch: answering({ success: false, 'error-codes': ['invalid-input-response'] }),
      }),
    ).toEqual({ success: false, reason: 'invalid' });
    expect(
      await verifyTurnstile('used', {
        secret: 's',
        fetch: answering({ success: false, 'error-codes': ['timeout-or-duplicate'] }),
      }),
    ).toEqual({ success: false, reason: 'spent' });
    expect(
      await verifyTurnstile('t', {
        secret: 's',
        expectedHostname: 'streamerpay.example',
        fetch: answering({ success: true, hostname: 'evil.example' }),
      }),
    ).toEqual({ success: false, reason: 'mismatch' });
    expect(
      await verifyTurnstile('t', {
        secret: 's',
        expectedAction: 'email_code',
        fetch: answering({ success: true, action: 'notify_me' }),
      }),
    ).toEqual({ success: false, reason: 'mismatch' });
  });

  it('fails closed when the token is missing, Cloudflare is down, or the secret is wrong', async () => {
    const fetch = answering({ success: true });
    expect(await verifyTurnstile('', { secret: 's', fetch })).toEqual({
      success: false,
      reason: 'missing',
    });
    expect(await verifyTurnstile('x'.repeat(2049), { secret: 's', fetch })).toEqual({
      success: false,
      reason: 'missing',
    });
    expect(fetch).not.toHaveBeenCalled();
    const down = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    expect(await verifyTurnstile('t', { secret: 's', fetch: down })).toEqual({
      success: false,
      reason: 'unavailable',
    });
    expect(await verifyTurnstile('t', { secret: 's', fetch: answering({}, 503) })).toEqual({
      success: false,
      reason: 'unavailable',
    });
    expect(
      await verifyTurnstile('t', {
        secret: 's',
        fetch: answering({ success: false, 'error-codes': ['invalid-input-secret'] }),
      }),
    ).toEqual({ success: false, reason: 'misconfigured' });
  });

  it('reads the secret only from the environment', () => {
    expect(turnstileSecret({ TURNSTILE_SECRET_KEY: 'from-env' })).toBe('from-env');
    expect(() => turnstileSecret({})).toThrow(/TURNSTILE_SECRET_KEY is not set/);
  });

  // Opt-in: calls Cloudflare with its published test secrets (TURNSTILE_LIVE_TEST=1).
  it.runIf(process.env.TURNSTILE_LIVE_TEST === '1')(
    'answers as documented for the published test secrets',
    async () => {
      const token = 'XXXX.DUMMY.TOKEN.XXXX';
      expect(await verifyTurnstile(token, { secret: TURNSTILE_TEST_SECRETS.pass })).toMatchObject({
        success: true,
      });
      expect(await verifyTurnstile(token, { secret: TURNSTILE_TEST_SECRETS.fail })).toEqual({
        success: false,
        reason: 'invalid',
      });
      expect(await verifyTurnstile(token, { secret: TURNSTILE_TEST_SECRETS.spent })).toEqual({
        success: false,
        reason: 'spent',
      });
    },
  );
});
