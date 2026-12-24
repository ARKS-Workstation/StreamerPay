import { OAuth2RequestError, OAuth2Tokens } from 'arctic';

/**
 * Twitch sign-in for creators (plan 9.1, 10.6): the authorization URL asking only for
 * `user:read:email`, the code exchanged for a user token, the user read once from Helix, and the
 * token revoked. Nothing here keeps a token: the caller uses it for the one Helix call and lets
 * it go (10.6), and `revoke` ends it at Twitch as well.
 *
 * Built on Arctic's token parsing and errors (plan 3.4 Auth) with the requests Arctic's Twitch
 * provider sends: Twitch takes the client secret in the form body, not HTTP Basic, which Arctic's
 * generic client would send. Unlike that provider, the endpoints can be pointed elsewhere, so the
 * UI checks sign in against a local stand-in for Twitch on the same code path as production.
 */

/** Twitch's hosts: `id.twitch.tv` for OAuth, `api.twitch.tv` for Helix. */
export const TWITCH_ID_ORIGIN = 'https://id.twitch.tv';
export const TWITCH_API_ORIGIN = 'https://api.twitch.tv';

/** The one scope a creator is asked for (plan 9.1). */
export const TWITCH_SCOPES = ['user:read:email'] as const;

export interface TwitchSettings {
  clientId: string;
  clientSecret: string;
  /** Our callback, exactly as registered in the Twitch developer console. */
  redirectUri: string;
  /** Default `TWITCH_ID_ORIGIN`; the UI checks point it at their stand-in. */
  idOrigin?: string;
  /** Default `TWITCH_API_ORIGIN`. */
  apiOrigin?: string;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
}

/** A Twitch account as Helix's Get Users gives it with `user:read:email`. */
export interface TwitchUser {
  /** The stable user ID: the channel's ID on Twitch. */
  id: string;
  /** The login, lowercase: the channel's URL name. */
  login: string;
  displayName: string;
  /** The account's verified address; Twitch leaves it out when there is none. */
  email: string | null;
  /** Its picture's address as Twitch gave it, not yet checked (`channelAvatarUrl`). */
  avatarUrl: string | null;
}

/** What the code exchange gave: the user token, held only while signing in. */
export interface TwitchGrant {
  accessToken: string;
  scopes: string[];
}

/** Twitch answered something other than what the API documents. */
export class TwitchApiError extends Error {
  constructor(
    message: string,
    readonly status: number | null = null,
  ) {
    super(message);
    this.name = 'TwitchApiError';
  }
}

export interface TwitchSignIn {
  authorizationUrl(state: string): URL;
  exchange(code: string): Promise<TwitchGrant>;
  user(accessToken: string): Promise<TwitchUser>;
  revoke(accessToken: string): Promise<void>;
}

const trim = (origin: string) => origin.replace(/\/+$/, '');

export function twitchSignIn(settings: TwitchSettings): TwitchSignIn {
  const idOrigin = trim(settings.idOrigin ?? TWITCH_ID_ORIGIN);
  const apiOrigin = trim(settings.apiOrigin ?? TWITCH_API_ORIGIN);
  const fetcher = settings.fetch ?? globalThis.fetch;
  const timeoutMs = settings.timeoutMs ?? 10_000;

  const send = async (url: string, init: RequestInit): Promise<Response> => {
    try {
      return await fetcher(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      throw new TwitchApiError(`Twitch could not be reached: ${(error as Error).message}`);
    }
  };

  const form = (fields: Record<string, string>) => ({
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: new URLSearchParams(fields).toString(),
  });

  return {
    authorizationUrl(state) {
      const url = new URL(`${idOrigin}/oauth2/authorize`);
      url.searchParams.set('response_type', 'code');
      url.searchParams.set('client_id', settings.clientId);
      url.searchParams.set('redirect_uri', settings.redirectUri);
      url.searchParams.set('scope', TWITCH_SCOPES.join(' '));
      url.searchParams.set('state', state);
      return url;
    },

    async exchange(code) {
      const response = await send(
        `${idOrigin}/oauth2/token`,
        form({
          grant_type: 'authorization_code',
          code,
          redirect_uri: settings.redirectUri,
          client_id: settings.clientId,
          client_secret: settings.clientSecret,
        }),
      );
      const data = (await response.json().catch(() => null)) as Record<string, unknown> | null;
      if (response.status === 400 || response.status === 401) {
        // Twitch answers a bad code with `message`; OAuth servers in general with `error`.
        const code = typeof data?.error === 'string' ? data.error : 'invalid_grant';
        const message = typeof data?.message === 'string' ? data.message : null;
        throw new OAuth2RequestError(code, message, null, null);
      }
      if (response.status !== 200 || !data) {
        throw new TwitchApiError('Twitch refused the code exchange', response.status);
      }
      const tokens = new OAuth2Tokens(data);
      const scope = data.scope;
      return {
        accessToken: tokens.accessToken(),
        scopes: Array.isArray(scope) ? scope.filter((s): s is string => typeof s === 'string') : [],
      };
    },

    async user(accessToken) {
      const response = await send(`${apiOrigin}/helix/users`, {
        headers: { Authorization: `Bearer ${accessToken}`, 'Client-Id': settings.clientId },
      });
      if (response.status !== 200) {
        throw new TwitchApiError('Twitch did not give the account', response.status);
      }
      const body = (await response.json().catch(() => null)) as {
        data?: Record<string, unknown>[];
      } | null;
      const user = body?.data?.[0];
      if (
        !user ||
        typeof user.id !== 'string' ||
        !/^[0-9]{1,20}$/.test(user.id) ||
        typeof user.login !== 'string' ||
        user.login === ''
      ) {
        throw new TwitchApiError('Twitch gave an account without an ID or login', 200);
      }
      const email = typeof user.email === 'string' && user.email.includes('@') ? user.email : null;
      return {
        id: user.id,
        login: user.login.toLowerCase(),
        displayName: typeof user.display_name === 'string' ? user.display_name : user.login,
        email,
        avatarUrl:
          typeof user.profile_image_url === 'string' && user.profile_image_url !== ''
            ? user.profile_image_url
            : null,
      };
    },

    async revoke(accessToken) {
      const response = await send(
        `${idOrigin}/oauth2/revoke`,
        form({ client_id: settings.clientId, token: accessToken }),
      );
      await response.body?.cancel();
      if (response.status !== 200) {
        throw new TwitchApiError('Twitch did not revoke the token', response.status);
      }
    },
  };
}
