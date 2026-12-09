import { loadEnvironment, publicOrigin, twitchEnvironmentSchema } from '@sp/config';
import {
  ChannelTakenError,
  ClosedAccountError,
  signInCreator,
  type SessionStore,
  type SignedInCreator,
} from '@sp/db';
import {
  clearSignInCookie,
  JOIN_PATH,
  loadKeyrings,
  newSignInNonce,
  openSignInState,
  readLeadToken,
  readSignInCookie,
  sameBrowser,
  sealSignInState,
  serializeSignInCookie,
  SIGN_IN_STATE_SECONDS,
  type Keyring,
} from '@sp/domain';
import { twitchSignIn, type TwitchSignIn, type TwitchUser } from '@sp/integrations';
import type postgres from 'postgres';

import { webSessionStore, webSql } from './db';
import { webEnvironment } from './env';
import { referralCode } from './join';
import { requestLogger } from './log';
import { startSession } from './session';

/**
 * Creator sign-in with Twitch (plan 9.1, 10.6, P26). `/auth/twitch` seals the lead token and
 * referral code that `/join` carried into the OAuth state, sets a short-lived cookie holding the
 * state's nonce, and sends the browser to Twitch asking only for `user:read:email`. Twitch sends
 * it back to `/auth/twitch/callback`, which accepts the state only from that browser and before
 * it expires, exchanges the code, reads the account once, revokes the token and lets it go, then
 * makes or finds the account (`signInCreator`) and starts the session. Every way it can fail
 * returns to `/join` with what happened and the token and code kept, so "try again" is one press.
 */

export const TWITCH_START_PATH = '/auth/twitch';
export const TWITCH_CALLBACK_PATH = '/auth/twitch/callback';

/** Where a creator lands once signed in. M1a.27 puts the terms screen here. */
export const AFTER_SIGN_IN_PATH = '/';

/** Why a sign-in came back to `/join`; the page says what happened and what to do. */
export const SIGN_IN_PROBLEMS = [
  'cancelled',
  'expired',
  'failed',
  'no_email',
  'unavailable',
  'channel_taken',
  'closed',
] as const;
export type SignInProblem = (typeof SIGN_IN_PROBLEMS)[number];

export const signInProblem = (value: string | null | undefined): SignInProblem | null =>
  SIGN_IN_PROBLEMS.find((problem) => problem === value) ?? null;

/** What `/join` says for each problem (design 9.3: what happened, then what to do). */
export const SIGN_IN_PROBLEM_TEXT: Record<SignInProblem, string> = {
  cancelled:
    'Twitch sign-in was cancelled, so nothing was set up. Sign in again when you’re ready.',
  expired:
    'That sign-in took too long or started in another browser, so nothing was set up. Start again here.',
  failed: 'Twitch didn’t finish signing you in, so nothing was set up. Try again in a minute.',
  no_email:
    'Your Twitch account has no verified email address. Verify one in Twitch’s settings, then sign in again.',
  unavailable: 'Twitch sign-in isn’t switched on here yet.',
  channel_taken:
    'This Twitch channel is already on another StreamerPay account. Sign in with the account that added it, or contact support.',
  closed:
    'This Twitch account belonged to a closed StreamerPay account. Contact support to reopen it.',
};

export interface TwitchSignInDeps {
  sql: postgres.Sql;
  sealing: Keyring;
  /** Null when no Twitch credentials are set (development without the owners' app). */
  twitch: TwitchSignIn | null;
  sessions?: SessionStore;
  clock?: () => Date;
}

let sealing: Keyring | undefined;
let twitch: TwitchSignIn | null | undefined;

const webTwitchDeps = (): TwitchSignInDeps => {
  sealing ??= loadKeyrings().sealing;
  if (twitch === undefined) {
    const env = loadEnvironment(twitchEnvironmentSchema);
    twitch =
      env.TWITCH_CLIENT_ID && env.TWITCH_CLIENT_SECRET
        ? twitchSignIn({
            clientId: env.TWITCH_CLIENT_ID,
            clientSecret: env.TWITCH_CLIENT_SECRET,
            redirectUri: `${publicOrigin(webEnvironment())}${TWITCH_CALLBACK_PATH}`,
            ...(env.TWITCH_ID_ORIGIN ? { idOrigin: env.TWITCH_ID_ORIGIN } : {}),
            ...(env.TWITCH_API_ORIGIN ? { apiOrigin: env.TWITCH_API_ORIGIN } : {}),
          })
        : null;
  }
  return { sql: webSql(), sealing, twitch, sessions: webSessionStore() };
};

/** `/join`, with a problem to show and the token and referral code to carry on. */
export function joinWith(
  problem: SignInProblem,
  carried: { leadToken: string | null; ref: string | null },
): string {
  const query = new URLSearchParams({ signin: problem });
  if (carried.leadToken) query.set('t', carried.leadToken);
  if (carried.ref) query.set('ref', carried.ref);
  return `${JOIN_PATH}?${query.toString()}`;
}

const redirect = (location: string, cookies: string[] = []): Response => {
  const headers = new Headers({ Location: location, 'Cache-Control': 'no-store' });
  for (const cookie of cookies) headers.append('Set-Cookie', cookie);
  return new Response(null, { status: 303, headers });
};

export function twitchRoutes(getDeps: () => TwitchSignInDeps = webTwitchDeps) {
  return {
    /**
     * GET, with `t` and `ref` when `/join` had them: off to Twitch. A token that does not read
     * is dropped, as on `/join`, so the state never carries anything but our own token.
     */
    start: (request: Request): Response => {
      const deps = getDeps();
      const url = new URL(request.url);
      const token = url.searchParams.get('t');
      const carried = {
        leadToken: token && readLeadToken(deps.sealing, token) ? token : null,
        ref: referralCode(url.searchParams.get('ref')),
      };
      if (!deps.twitch) return redirect(joinWith('unavailable', carried));
      const now = (deps.clock ?? (() => new Date()))();
      const nonce = newSignInNonce();
      const state = sealSignInState(deps.sealing, {
        provider: 'twitch',
        nonce,
        ...carried,
        expiresAt: new Date(now.getTime() + SIGN_IN_STATE_SECONDS * 1000),
      });
      const target = deps.twitch.authorizationUrl(state).toString();
      return redirect(target, [serializeSignInCookie(nonce)]);
    },

    /**
     * GET from Twitch with `code` and `state`, or `error` when the person said no. The token
     * lives only in this function: it reads the account, is revoked, and is never stored or
     * logged (10.6).
     */
    callback: async (request: Request): Promise<Response> => {
      const deps = getDeps();
      const log = requestLogger(request.headers);
      const url = new URL(request.url);
      const now = (deps.clock ?? (() => new Date()))();
      const state = openSignInState(deps.sealing, url.searchParams.get('state'), {
        provider: 'twitch',
        now,
      });
      const clear = clearSignInCookie();
      const carried = { leadToken: state?.leadToken ?? null, ref: state?.ref ?? null };
      const back = (problem: SignInProblem) => redirect(joinWith(problem, carried), [clear]);
      if (!state || !sameBrowser(state, readSignInCookie(request.headers.get('cookie')))) {
        log.info({ event: 'signin.twitch', outcome: 'bad_state' }, 'twitch sign-in refused');
        return redirect(joinWith('expired', { leadToken: null, ref: null }), [clear]);
      }
      if (url.searchParams.has('error')) {
        log.info({ event: 'signin.twitch', outcome: 'cancelled' }, 'twitch sign-in cancelled');
        return back('cancelled');
      }
      if (!deps.twitch) return back('unavailable');
      const code = url.searchParams.get('code');
      if (!code) return back('failed');

      let user: TwitchUser;
      let scopes: string[];
      try {
        const grant = await deps.twitch.exchange(code);
        scopes = grant.scopes;
        try {
          user = await deps.twitch.user(grant.accessToken);
        } finally {
          // Ended at Twitch as soon as it has been used; a failure here leaves a token that
          // expires on its own and that we never kept.
          await deps.twitch.revoke(grant.accessToken).catch((error: unknown) => {
            log.warn({ err: error, event: 'signin.twitch.revoke' }, 'twitch token not revoked');
          });
        }
      } catch (error) {
        log.warn(
          { err: error, event: 'signin.twitch', outcome: 'failed' },
          'twitch sign-in failed',
        );
        return back('failed');
      }
      if (!user.email) return back('no_email');

      const lead = readLeadToken(deps.sealing, state.leadToken);
      let signedIn: SignedInCreator;
      try {
        signedIn = await signInCreator(deps.sql, {
          provider: 'twitch',
          subject: user.id,
          email: user.email,
          scopes,
          channel: {
            platform: 'twitch',
            platformChannelId: user.id,
            displayName: user.displayName,
            name: user.login,
          },
          lead,
          now,
        });
      } catch (error) {
        if (error instanceof ChannelTakenError) return back('channel_taken');
        if (error instanceof ClosedAccountError) return back('closed');
        throw error;
      }
      const { setCookie } = await startSession(
        request,
        { userId: signedIn.userId, method: 'twitch' },
        deps.sessions,
      );
      log.info(
        { event: 'signin.twitch', outcome: 'signed_in', newCreator: signedIn.newCreator },
        'creator signed in with twitch',
      );
      return redirect(AFTER_SIGN_IN_PATH, [setCookie, clear]);
    },
  };
}
