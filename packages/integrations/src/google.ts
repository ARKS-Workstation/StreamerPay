import { CodeChallengeMethod, decodeIdToken, OAuth2Client, type OAuth2Tokens } from 'arctic';

/**
 * Google sign-in for YouTube creators (plan 9.1, 10.6): the authorization URL asking only for
 * `openid email profile`, and the code exchanged for an ID token, which names the account. Google
 * is asked for no offline access, so it gives no refresh token; its short-lived access token is
 * never read, returned or kept here. It is not revoked either, unlike Twitch's: Google revokes
 * the person's whole permission with it, so every sign-in would ask for consent again, and the
 * later incremental permission for YouTube (M1b) would be lost with it.
 *
 * These are the requests of Arctic's Google provider (plan 3.4 Auth), made with Arctic's own
 * generic client: PKCE with S256, and the client secret as HTTP Basic. That provider fixes
 * Google's addresses; here they are settings, so the UI checks sign in against a local stand-in
 * on the same code path as production. The ID token comes straight from Google's token endpoint
 * over TLS, which OpenID Connect accepts in place of checking its signature (Core 3.1.3.7); who
 * issued it, for whom, and until when are checked all the same.
 */

/** Google's hosts: the account chooser and consent, and the token endpoint. */
export const GOOGLE_AUTH_ORIGIN = 'https://accounts.google.com';
export const GOOGLE_TOKEN_ORIGIN = 'https://oauth2.googleapis.com';

/** The scopes a creator is asked for (plan 9.1): who they are, and nothing on YouTube. */
export const GOOGLE_SCOPES = ['openid', 'email', 'profile'] as const;

/** Who Google says it is in an ID token: with or without the scheme. */
const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];

/** Clocks differ a little; an ID token this long past its end is still accepted. */
const CLOCK_SKEW_SECONDS = 60;

export interface GoogleSettings {
  clientId: string;
  clientSecret: string;
  /** Our callback, exactly as registered in the Google Cloud console. */
  redirectUri: string;
  /** Default `GOOGLE_AUTH_ORIGIN`; the UI checks point it at their stand-in. */
  authOrigin?: string;
  /** Default `GOOGLE_TOKEN_ORIGIN`. */
  tokenOrigin?: string;
  timeoutMs?: number;
  clock?: () => Date;
}

/** A Google account as its ID token gives it, with the scopes Google granted. */
export interface GoogleAccount {
  /** The stable account ID (`sub`); an address can change hands, this cannot. */
  subject: string;
  /** The account's address, only when Google says it is verified. */
  email: string | null;
  scopes: string[];
}

/** Google answered something other than what OpenID Connect documents. */
export class GoogleSignInError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GoogleSignInError';
  }
}

export interface GoogleSignIn {
  /** `codeVerifier` is PKCE's secret: only its S256 hash is in the URL. */
  authorizationUrl(state: string, codeVerifier: string): URL;
  account(code: string, codeVerifier: string): Promise<GoogleAccount>;
}

const trim = (origin: string) => origin.replace(/\/+$/, '');

async function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new GoogleSignInError('Google did not answer in time'));
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function googleSignIn(settings: GoogleSettings): GoogleSignIn {
  const authorize = `${trim(settings.authOrigin ?? GOOGLE_AUTH_ORIGIN)}/o/oauth2/v2/auth`;
  const token = `${trim(settings.tokenOrigin ?? GOOGLE_TOKEN_ORIGIN)}/token`;
  const client = new OAuth2Client(settings.clientId, settings.clientSecret, settings.redirectUri);
  const clock = settings.clock ?? (() => new Date());

  const identity = (tokens: OAuth2Tokens): { subject: string; email: string | null } => {
    let claims: Record<string, unknown>;
    try {
      claims = decodeIdToken(tokens.idToken()) as Record<string, unknown>;
    } catch {
      throw new GoogleSignInError('Google gave no readable ID token');
    }
    if (!GOOGLE_ISSUERS.includes(String(claims.iss))) {
      throw new GoogleSignInError('the ID token was not issued by Google');
    }
    if (claims.aud !== settings.clientId) {
      throw new GoogleSignInError('the ID token was issued for another client');
    }
    const now = clock().getTime() / 1000;
    if (typeof claims.exp !== 'number' || claims.exp + CLOCK_SKEW_SECONDS <= now) {
      throw new GoogleSignInError('the ID token has expired');
    }
    if (typeof claims.sub !== 'string' || !/^[\x21-\x7e]{1,255}$/.test(claims.sub)) {
      throw new GoogleSignInError('the ID token names no account');
    }
    const verified = claims.email_verified === true || claims.email_verified === 'true';
    const email =
      verified && typeof claims.email === 'string' && claims.email.includes('@')
        ? claims.email
        : null;
    return { subject: claims.sub, email };
  };

  return {
    authorizationUrl: (state, codeVerifier) =>
      client.createAuthorizationURLWithPKCE(
        authorize,
        state,
        CodeChallengeMethod.S256,
        codeVerifier,
        [...GOOGLE_SCOPES],
      ),

    async account(code, codeVerifier) {
      const tokens = await within(
        client.validateAuthorizationCode(token, code, codeVerifier),
        settings.timeoutMs ?? 10_000,
      );
      return { ...identity(tokens), scopes: tokens.hasScopes() ? tokens.scopes() : [] };
    },
  };
}
