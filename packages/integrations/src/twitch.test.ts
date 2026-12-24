import { OAuth2RequestError } from 'arctic';
import { describe, expect, it } from 'vitest';

import { TWITCH_ID_ORIGIN, TwitchApiError, twitchSignIn, type TwitchSettings } from './twitch';

/** A fetch that answers from `answer` and keeps every request it was given. */
function fakeFetch(answer: (url: string, init: RequestInit) => Response) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch = ((input: string | URL | Request, init: RequestInit = {}) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init });
    return Promise.resolve(answer(url, init));
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

const settings = (fetch: typeof globalThis.fetch): TwitchSettings => ({
  clientId: 'clientid123456',
  clientSecret: 'secret-secret-secret-secret',
  redirectUri: 'https://streamerpay.example/auth/twitch/callback',
  fetch,
});

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('Twitch sign-in client (plan 9.1, 10.6)', () => {
  it('asks Twitch for user:read:email only, with our state and callback', () => {
    const client = twitchSignIn(settings(fakeFetch(() => json(200, {})).fetch));
    const url = client.authorizationUrl('1.sealed-state');
    expect(url.origin).toBe(TWITCH_ID_ORIGIN);
    expect(url.pathname).toBe('/oauth2/authorize');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: 'code',
      client_id: 'clientid123456',
      redirect_uri: 'https://streamerpay.example/auth/twitch/callback',
      scope: 'user:read:email',
      state: '1.sealed-state',
    });
  });

  it('exchanges the code with the secret in the form body, as Twitch requires', async () => {
    const { fetch, calls } = fakeFetch(() =>
      json(200, {
        access_token: 'access-1',
        refresh_token: 'refresh-1',
        expires_in: 14_000,
        scope: ['user:read:email'],
        token_type: 'bearer',
      }),
    );
    const grant = await twitchSignIn(settings(fetch)).exchange('the-code');
    expect(grant).toEqual({ accessToken: 'access-1', scopes: ['user:read:email'] });
    const call = calls[0];
    expect(call?.url).toBe('https://id.twitch.tv/oauth2/token');
    expect(call?.init.method).toBe('POST');
    expect(new Headers(call?.init.headers).get('authorization')).toBeNull();
    expect(Object.fromEntries(new URLSearchParams(String(call?.init.body)))).toEqual({
      grant_type: 'authorization_code',
      code: 'the-code',
      redirect_uri: 'https://streamerpay.example/auth/twitch/callback',
      client_id: 'clientid123456',
      client_secret: 'secret-secret-secret-secret',
    });
  });

  it('reports a refused code as an OAuth error, and anything else as Twitch failing', async () => {
    const refused = twitchSignIn(
      settings(
        fakeFetch(() => json(400, { status: 400, message: 'Invalid authorization code' })).fetch,
      ),
    );
    await expect(refused.exchange('old')).rejects.toBeInstanceOf(OAuth2RequestError);
    const down = twitchSignIn(settings(fakeFetch(() => new Response('', { status: 503 })).fetch));
    await expect(down.exchange('code')).rejects.toBeInstanceOf(TwitchApiError);
    const noToken = twitchSignIn(settings(fakeFetch(() => json(200, { scope: [] })).fetch));
    await expect(noToken.exchange('code')).rejects.toThrow();
    const unreachable = twitchSignIn(
      settings((() => Promise.reject(new Error('ECONNRESET'))) as typeof globalThis.fetch),
    );
    await expect(unreachable.exchange('code')).rejects.toThrow(/could not be reached/);
  });

  it('reads the account once, with the token and the client ID', async () => {
    const { fetch, calls } = fakeFetch(() =>
      json(200, {
        data: [
          {
            id: '141981764',
            login: 'TwitchDev',
            display_name: 'TwitchDev',
            email: 'dev@example.com',
            profile_image_url: 'https://static-cdn.jtvnw.net/jtv_user_pictures/dev.png',
          },
        ],
      }),
    );
    const user = await twitchSignIn(settings(fetch)).user('access-1');
    expect(user).toEqual({
      id: '141981764',
      login: 'twitchdev',
      displayName: 'TwitchDev',
      email: 'dev@example.com',
      avatarUrl: 'https://static-cdn.jtvnw.net/jtv_user_pictures/dev.png',
    });
    expect(calls[0]?.url).toBe('https://api.twitch.tv/helix/users');
    const headers = new Headers(calls[0]?.init.headers);
    expect(headers.get('authorization')).toBe('Bearer access-1');
    expect(headers.get('client-id')).toBe('clientid123456');
  });

  it('gives no email for an account without one, and refuses an account without an ID', async () => {
    const noEmail = twitchSignIn(
      settings(fakeFetch(() => json(200, { data: [{ id: '5', login: 'nomail' }] })).fetch),
    );
    expect(await noEmail.user('t')).toEqual({
      id: '5',
      login: 'nomail',
      displayName: 'nomail',
      email: null,
      avatarUrl: null,
    });
    for (const body of [
      { data: [] },
      { data: [{ login: 'x' }] },
      { data: [{ id: 'abc', login: 'x' }] },
      {},
    ]) {
      const client = twitchSignIn(settings(fakeFetch(() => json(200, body)).fetch));
      await expect(client.user('t')).rejects.toBeInstanceOf(TwitchApiError);
    }
    const expired = twitchSignIn(settings(fakeFetch(() => json(401, {})).fetch));
    await expect(expired.user('t')).rejects.toBeInstanceOf(TwitchApiError);
  });

  it('revokes the token, and points every call at another origin when told to', async () => {
    const { fetch, calls } = fakeFetch(() => new Response(null, { status: 200 }));
    const client = twitchSignIn({
      ...settings(fetch),
      idOrigin: 'http://localhost:3150/',
      apiOrigin: 'http://localhost:3150',
    });
    await client.revoke('access-1');
    expect(calls[0]?.url).toBe('http://localhost:3150/oauth2/revoke');
    expect(Object.fromEntries(new URLSearchParams(String(calls[0]?.init.body)))).toEqual({
      client_id: 'clientid123456',
      token: 'access-1',
    });
    expect(client.authorizationUrl('s').origin).toBe('http://localhost:3150');
    const refused = twitchSignIn(settings(fakeFetch(() => json(400, {})).fetch));
    await expect(refused.revoke('t')).rejects.toBeInstanceOf(TwitchApiError);
  });
});
