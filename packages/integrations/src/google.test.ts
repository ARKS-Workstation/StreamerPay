import { createHash } from 'node:crypto';

import { OAuth2RequestError } from 'arctic';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { googleSignIn, GoogleSignInError, type GoogleSettings } from './google';

const CLIENT = '123456789012-abcdef0123.apps.googleusercontent.com';
const NOW = new Date('2027-01-10T12:00:00Z');
const settings: GoogleSettings = {
  clientId: CLIENT,
  clientSecret: 'google-client-secret-0000',
  redirectUri: 'https://streamerpay.example/auth/google/callback',
  clock: () => NOW,
};
const VERIFIER = 'v'.repeat(43);

const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const claims = {
  iss: 'https://accounts.google.com',
  aud: CLIENT,
  sub: '110169484474386276334',
  email: 'tuber@example.com',
  email_verified: true,
  exp: NOW.getTime() / 1000 + 3600,
};
const idToken = (over: Record<string, unknown> = {}) =>
  `${part({ alg: 'RS256', typ: 'JWT' })}.${part({ ...claims, ...over })}.${part('signature')}`;

/** Google's token endpoint, answering `body`; keeps the requests it was sent. */
function answering(status: number, body: unknown) {
  const calls: Request[] = [];
  vi.stubGlobal('fetch', (request: Request) => {
    calls.push(request);
    return Promise.resolve(new Response(JSON.stringify(body), { status }));
  });
  return calls;
}
const granted = (over: Record<string, unknown> = {}) => ({
  access_token: 'ya29.access',
  expires_in: 3599,
  scope: 'openid https://www.googleapis.com/auth/userinfo.email',
  token_type: 'Bearer',
  id_token: idToken(over),
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Google sign-in client (plan 9.1, 10.6)', () => {
  it('asks Google for openid, email and profile only, with PKCE and no offline access', () => {
    const url = googleSignIn(settings).authorizationUrl('1.sealed-state', VERIFIER);
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: 'code',
      client_id: CLIENT,
      redirect_uri: 'https://streamerpay.example/auth/google/callback',
      scope: 'openid email profile',
      state: '1.sealed-state',
      code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(VERIFIER).digest('base64url'),
    });
  });

  it('exchanges the code with the verifier and reads the account from the ID token', async () => {
    const calls = answering(200, granted());
    expect(await googleSignIn(settings).account('the-code', VERIFIER)).toEqual({
      subject: '110169484474386276334',
      email: 'tuber@example.com',
      scopes: ['openid', 'https://www.googleapis.com/auth/userinfo.email'],
    });
    expect(calls).toHaveLength(1);
    const request = calls[0] as Request;
    expect(request.url).toBe('https://oauth2.googleapis.com/token');
    expect(request.headers.get('authorization')).toBe(
      `Basic ${Buffer.from(`${CLIENT}:google-client-secret-0000`).toString('base64')}`,
    );
    expect(Object.fromEntries(new URLSearchParams(await request.text()))).toEqual({
      grant_type: 'authorization_code',
      code: 'the-code',
      redirect_uri: 'https://streamerpay.example/auth/google/callback',
      code_verifier: VERIFIER,
    });
  });

  it('gives an address only when Google says it is verified', async () => {
    for (const over of [
      { email_verified: false },
      { email_verified: undefined },
      { email: undefined },
    ]) {
      answering(200, granted(over));
      expect((await googleSignIn(settings).account('c', VERIFIER)).email).toBeNull();
    }
  });

  it('refuses an ID token from someone else, for someone else, past its end, or for nobody', async () => {
    for (const over of [
      { iss: 'https://accounts.example.com' },
      { aud: '999-other.apps.googleusercontent.com' },
      { aud: [CLIENT, 'other'] },
      { exp: NOW.getTime() / 1000 - 61 },
      { exp: undefined },
      { sub: undefined },
      { sub: '' },
    ]) {
      answering(200, granted(over));
      await expect(googleSignIn(settings).account('c', VERIFIER)).rejects.toBeInstanceOf(
        GoogleSignInError,
      );
    }
    for (const id_token of [undefined, 'not-a-token']) {
      answering(200, { ...granted(), id_token });
      await expect(googleSignIn(settings).account('c', VERIFIER)).rejects.toBeInstanceOf(
        GoogleSignInError,
      );
    }
  });

  it('reports a refused code as an OAuth error, and a silent Google as its own', async () => {
    answering(400, { error: 'invalid_grant', error_description: 'Bad Request' });
    await expect(googleSignIn(settings).account('old', VERIFIER)).rejects.toBeInstanceOf(
      OAuth2RequestError,
    );
    vi.stubGlobal('fetch', () => new Promise(() => undefined));
    await expect(
      googleSignIn({ ...settings, timeoutMs: 20 }).account('c', VERIFIER),
    ).rejects.toThrow(/in time/);
  });

  it('points both steps at another origin when told to', async () => {
    const calls = answering(200, granted());
    const client = googleSignIn({
      ...settings,
      authOrigin: 'http://localhost:3151/',
      tokenOrigin: 'http://localhost:3151',
    });
    expect(client.authorizationUrl('s', VERIFIER).origin).toBe('http://localhost:3151');
    await client.account('c', VERIFIER);
    expect(calls[0]?.url).toBe('http://localhost:3151/token');
  });
});
