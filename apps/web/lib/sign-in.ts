import {
  googleEnvironmentSchema,
  loadEnvironment,
  publicOrigin,
  twitchEnvironmentSchema,
} from '@sp/config';
import {
  agreedVersions,
  ChannelTakenError,
  ClosedAccountError,
  creatorChannels,
  inviterWith,
  signInCreator,
  signInKnown,
  SignupsClosedError,
  type PlatformSignIn,
  type SessionStore,
  type SignedInCreator,
  type TransactionalQueue,
} from '@sp/db';
import {
  acceptRequestId,
  channelAvatarUrl,
  clearSignInCookie,
  JOIN_PATH,
  loadKeyrings,
  newSignInNonce,
  openSignInState,
  readCreatorCode,
  readLeadToken,
  readSignInCookie,
  REF_PARAM,
  REQUEST_ID_HEADER,
  sameBrowser,
  sealSignInState,
  serializeSignInCookie,
  SIGN_IN_STATE_SECONDS,
  signInCodeVerifier,
  signInReturn,
  type Keyring,
  type SignInReturn,
  type SignInState,
} from '@sp/domain';
import { addedSignInNotice } from '@sp/emails';
import { googleSignIn, twitchSignIn, type GoogleSignIn, type TwitchSignIn } from '@sp/integrations';
import type postgres from 'postgres';

import { currentCreator } from './creator';
import { nextStep } from './creator-terms';
import { webSessionStore, webSql } from './db';
import { webEnvironment, webPublicOrigin } from './env';
import {
  CHANNEL_CHECK_PATH,
  joinPage,
  pressedHere,
  PROVIDER_NAME,
  RETURN_PATH,
  SIGN_IN_START_PATH,
  type JoinProvider,
} from './join';
import { requestLogger } from './log';
import { webMessageQueue } from './message-queue';
import { startSession } from './session';
import { signupsOpen } from './signups';

/**
 * Creator sign-in with Twitch, or with Google for YouTube creators (plan 9.1, 10.6, P26).
 * `/auth/<platform>` seals the lead token that `/join` carried, and who invited the person, into
 * the OAuth state, sets a short-lived cookie holding the state's nonce and nothing else, and sends
 * the browser to the platform. The platform sends it back to `/auth/<platform>/callback`, which
 * accepts the state only from that browser, for that platform and before it expires, exchanges the
 * code, reads the account once and lets the token go, then makes or finds the account
 * (`signInCreator`) and starts the session. Every way it can fail returns to `/join` with what
 * happened and the token and code kept, so "try again" is one press; someone who is signed in
 * already goes on to their own step.
 *
 * Another page can ask for a sign-in too (`RETURN_PATH`: `/activate`). It gets the person back
 * either way, and it gives nobody a new account: someone who picks the wrong platform there should
 * hear that, not find themselves signed up.
 */

/** Where the platform sends the browser back; registered with it exactly as it is here. */
export const callbackPath = (provider: JoinProvider) => `${SIGN_IN_START_PATH[provider]}/callback`;

/** Why a sign-in came back to `/join`; the page says what happened and what to do. */
export const SIGN_IN_PROBLEMS = [
  'cancelled',
  'expired',
  'failed',
  'no_email',
  'unavailable',
  'channel_taken',
  'closed',
  'not_open',
  'no_account',
  'by_code',
] as const;
export type SignInProblem = (typeof SIGN_IN_PROBLEMS)[number];

export const signInProblem = (value: string | null | undefined): SignInProblem | null =>
  SIGN_IN_PROBLEMS.find((problem) => problem === value) ?? null;

/** What `/join` says for each problem (design 9.3: what happened, then what to do). */
export function signInProblemText(problem: SignInProblem, provider: JoinProvider): string {
  const name = PROVIDER_NAME[provider];
  switch (problem) {
    case 'cancelled':
      return `${name} sign-in was cancelled, so nothing was set up. Sign in again when you’re ready.`;
    case 'expired':
      return 'That sign-in took too long or started in another browser, so nothing was set up. Start again here.';
    case 'failed':
      return `${name} didn’t finish signing you in, so nothing was set up. Try again in a minute.`;
    case 'no_email':
      return `Your ${name} account has no verified email address. Verify one in your ${name} account settings, then sign in again.`;
    case 'unavailable':
      return `${name} sign-in isn’t switched on here yet.`;
    case 'channel_taken':
      return `This ${name} channel is already on another StreamerPay account. Sign in with the account that added it, or contact support.`;
    case 'closed':
      return `We closed the StreamerPay account that this ${name} account had. Contact support if you want to come back.`;
    case 'not_open':
      return `No StreamerPay account uses this ${name} account, and sign-ups aren’t open right now, so nothing was set up.`;
    case 'no_account':
      return `No StreamerPay account uses this ${name} account. Sign in with the one that has your game.`;
    case 'by_code':
      return 'The code from our email opens your games, but not your dashboard. Sign in the way you signed up, with Twitch or Google.';
  }
}

/** What a platform proved about the person, or null for the address when it proved none. */
type ProvedAccount = Pick<PlatformSignIn, 'subject' | 'scopes' | 'channel'> & {
  email: string | null;
};

/** A platform one signs in with, as the two routes use it. */
export interface SignInPlatform {
  /** Its sign-in page, given the sealed state and the browser's nonce. */
  authorizationUrl(state: string, nonce: string): URL;
  /** The account a callback's code stands for. Any token lives and ends in here (10.6). */
  account(
    code: string,
    nonce: string,
    log: ReturnType<typeof requestLogger>,
  ): Promise<ProvedAccount>;
}

/** Twitch: its account is its channel, so signing in proves the channel too. */
export const twitchPlatform = (
  twitch: TwitchSignIn,
  standIns: readonly string[] = [],
): SignInPlatform => ({
  authorizationUrl: (state) => twitch.authorizationUrl(state),
  account: async (code, _nonce, log) => {
    const grant = await twitch.exchange(code);
    try {
      const user = await twitch.user(grant.accessToken);
      return {
        subject: user.id,
        email: user.email,
        scopes: grant.scopes,
        channel: {
          platform: 'twitch',
          platformChannelId: user.id,
          displayName: user.displayName,
          name: user.login,
          avatarUrl: channelAvatarUrl(user.avatarUrl, standIns),
        },
      };
    } finally {
      // Ended at Twitch as soon as it has been used; a failure here leaves a token that expires
      // on its own and that we never kept.
      await twitch.revoke(grant.accessToken).catch((error: unknown) => {
        log.warn({ err: error, event: 'signin.twitch.revoke' }, 'twitch token not revoked');
      });
    }
  },
});

/** Google: it proves the person, not a YouTube channel, which M1a.26 checks next. */
export const googlePlatform = (google: GoogleSignIn): SignInPlatform => ({
  authorizationUrl: (state, nonce) => google.authorizationUrl(state, signInCodeVerifier(nonce)),
  account: async (code, nonce) => ({
    ...(await google.account(code, signInCodeVerifier(nonce))),
    channel: null,
  }),
});

export interface SignInDeps {
  sql: postgres.Sql;
  sealing: Keyring;
  /** PUBLIC_ORIGIN: whose pages are ours. */
  origin: string;
  /** Null when the platform's credentials are not set (development without the owners' app). */
  platform: SignInPlatform | null;
  /** Whether someone new can join, or only sign in to an account they have. */
  signupsOpen: () => Promise<boolean>;
  /** Takes the email to an owner whose account got another way to sign in, or came back. */
  queue: () => Promise<TransactionalQueue>;
  sessions?: SessionStore;
  clock?: () => Date;
}

const makePlatform: Record<JoinProvider, () => SignInPlatform | null> = {
  twitch: () => {
    const env = loadEnvironment(twitchEnvironmentSchema);
    if (!env.TWITCH_CLIENT_ID || !env.TWITCH_CLIENT_SECRET) return null;
    return twitchPlatform(
      twitchSignIn({
        clientId: env.TWITCH_CLIENT_ID,
        clientSecret: env.TWITCH_CLIENT_SECRET,
        redirectUri: `${publicOrigin(webEnvironment())}${callbackPath('twitch')}`,
        ...(env.TWITCH_ID_ORIGIN ? { idOrigin: env.TWITCH_ID_ORIGIN } : {}),
        ...(env.TWITCH_API_ORIGIN ? { apiOrigin: env.TWITCH_API_ORIGIN } : {}),
      }),
      env.TWITCH_API_ORIGIN ? [new URL(env.TWITCH_API_ORIGIN).origin] : [],
    );
  },
  google: () => {
    const env = loadEnvironment(googleEnvironmentSchema);
    if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) return null;
    return googlePlatform(
      googleSignIn({
        clientId: env.GOOGLE_CLIENT_ID,
        clientSecret: env.GOOGLE_CLIENT_SECRET,
        redirectUri: `${publicOrigin(webEnvironment())}${callbackPath('google')}`,
        ...(env.GOOGLE_AUTH_ORIGIN ? { authOrigin: env.GOOGLE_AUTH_ORIGIN } : {}),
        ...(env.GOOGLE_TOKEN_ORIGIN ? { tokenOrigin: env.GOOGLE_TOKEN_ORIGIN } : {}),
      }),
    );
  },
};

let sealing: Keyring | undefined;
const platforms: Partial<Record<JoinProvider, SignInPlatform | null>> = {};

const webSignInDeps = (provider: JoinProvider) => (): SignInDeps => {
  sealing ??= loadKeyrings().sealing;
  let platform = platforms[provider];
  if (platform === undefined) platform = platforms[provider] = makePlatform[provider]();
  return {
    sql: webSql(),
    sealing,
    origin: webPublicOrigin(),
    platform,
    signupsOpen,
    queue: webMessageQueue,
    sessions: webSessionStore(),
  };
};

/**
 * `/join`, or the page that asked for the sign-in, with a platform's problem to show, and the token
 * and the code of who invited them to carry on.
 */
export function joinWith(
  provider: JoinProvider,
  problem: SignInProblem,
  carried: { leadToken: string | null; ref: string | null; returnTo?: SignInReturn | null },
): string {
  const query = new URLSearchParams({ signin: problem, with: provider });
  if (carried.leadToken) query.set('t', carried.leadToken);
  if (carried.ref) query.set(REF_PARAM, carried.ref);
  const page = carried.returnTo ? RETURN_PATH[carried.returnTo] : JOIN_PATH;
  return `${page}?${query.toString()}`;
}

const redirect = (location: string, cookies: string[] = []): Response => {
  const headers = new Headers({ Location: location, 'Cache-Control': 'no-store' });
  for (const cookie of cookies) headers.append('Set-Cookie', cookie);
  return new Response(null, { status: 303, headers });
};

interface SignedInPerson {
  userId: string;
  newCreator: boolean;
  /** They had closed their account, and came back to it. */
  reopened: boolean;
  /** Who invited them was recorded with their new account. */
  referred: boolean;
  /** Where they go now. */
  next: string;
}

/**
 * Whether a sign-in goes to the channel check although the creator has a code: the first with
 * Google on an account that Twitch opened (Creator Terms 4.4), while it has no YouTube channel.
 * They can say "Not now", and find it in Settings later.
 */
async function offerChannelCheck(
  sql: postgres.Sql,
  provider: JoinProvider,
  signedIn: SignedInCreator,
): Promise<boolean> {
  if (provider !== 'google' || !signedIn.newIdentity) return false;
  const channels = await creatorChannels(sql, signedIn.creatorId);
  return !channels.some((channel) => channel.platform === 'youtube');
}

/**
 * Finds the person's account, or on `/join` makes it, and says where they go now: back to the page
 * that asked for the sign-in, or on to the step of their sign-up. Null when that page needs an
 * account they do not have.
 */
async function signIn(
  { sql, sealing: keys, signupsOpen: open, queue }: SignInDeps,
  { returnTo, leadToken, inviterId }: SignInState,
  person: Omit<PlatformSignIn, 'lead' | 'inviterId' | 'signupsOpen'>,
  requestId: string,
): Promise<SignedInPerson | null> {
  const mail = { queue, requestId, added: addedSignInNotice };
  if (returnTo) {
    const known = await signInKnown(sql, person, mail);
    const nothingNew = { newCreator: false, reopened: false, referred: false };
    return known && { ...known, ...nothingNew, next: RETURN_PATH[returnTo] };
  }
  const signedIn = await signInCreator(
    sql,
    {
      ...person,
      lead: readLeadToken(keys, leadToken),
      inviterId,
      signupsOpen: await open(),
    },
    mail,
  );
  const { userId, newCreator, reopened, referred, code } = signedIn;
  const agreedTerms = await agreedVersions(sql, userId, 'creator');
  const next = (await offerChannelCheck(sql, person.provider, signedIn))
    ? CHANNEL_CHECK_PATH
    : nextStep({ code, agreedTerms });
  return { userId, newCreator, reopened, referred, next };
}

export function signInRoutes(
  provider: JoinProvider,
  getDeps: () => SignInDeps = webSignInDeps(provider),
) {
  const event = `signin.${provider}`;
  return {
    /**
     * GET, with `t` and `ref` when `/join` had them, and `back` from another page: off to the
     * platform. A token that does not read is dropped, as on `/join`, so the state never carries
     * anything but our own token.
     *
     * With `ref` it goes on only from a press on our own page (`pressedHere`). A link to this
     * address from anywhere else leads to `/join` first, where the person reads who invited them:
     * it can neither sign them up nor make them somebody's referral behind their back. The code is
     * read here, once: the state names the creator it stood for, and nobody when their invite link
     * does not work.
     */
    start: async (request: Request): Promise<Response> => {
      const deps = getDeps();
      const url = new URL(request.url);
      const token = url.searchParams.get('t');
      const leadToken = token && readLeadToken(deps.sealing, token) ? token : null;
      const returnTo = signInReturn(url.searchParams.get('back'));
      const code = returnTo ? null : readCreatorCode(url.searchParams.get(REF_PARAM));
      if (code && !pressedHere(request.headers, deps.origin)) {
        return redirect(joinPage({ token: leadToken, ref: code }));
      }
      const inviter = code && (await inviterWith(deps.sql, code));
      const carried = { leadToken, ref: inviter ? code : null, returnTo };
      if (!deps.platform) return redirect(joinWith(provider, 'unavailable', carried));
      const now = (deps.clock ?? (() => new Date()))();
      const nonce = newSignInNonce();
      const state = sealSignInState(deps.sealing, {
        provider,
        nonce,
        ...carried,
        inviterId: inviter ? inviter.creatorId : null,
        expiresAt: new Date(now.getTime() + SIGN_IN_STATE_SECONDS * 1000),
      });
      return redirect(deps.platform.authorizationUrl(state, nonce).toString(), [
        serializeSignInCookie(nonce),
      ]);
    },

    /**
     * GET from the platform with `code` and `state`, or `error`: `access_denied` when the person
     * said no, anything else when the platform could not go on.
     */
    callback: async (request: Request): Promise<Response> => {
      const deps = getDeps();
      const log = requestLogger(request.headers);
      const url = new URL(request.url);
      const now = (deps.clock ?? (() => new Date()))();
      const state = openSignInState(deps.sealing, url.searchParams.get('state'), {
        provider,
        now,
      });
      const cookies = request.headers.get('cookie');
      if (!state || state.expired || !sameBrowser(state, readSignInCookie(cookies))) {
        log.info({ event, outcome: 'bad_state' }, 'sign-in refused');
        // The cookie stays: it can be that of a sign-in begun later, in another tab. A creator who
        // is signed in is back from one that is over, by the browser's Back for example. Another
        // page knows by itself what to show to someone who is signed in.
        const creator = state?.returnTo ? null : await currentCreator(request.headers, deps);
        if (creator) return redirect(nextStep(creator));
        // Our own state gives back what `/join` had put in it, as a link with the same `t` and
        // `ref` would. One that does not open gives nothing.
        return redirect(joinWith(provider, 'expired', state ?? { leadToken: null, ref: null }));
      }
      const clear = clearSignInCookie();
      const back = (problem: SignInProblem, detail?: Record<string, unknown>) => {
        log.info({ event, outcome: problem, ...detail }, 'sign-in did not finish');
        return redirect(joinWith(provider, problem, state), [clear]);
      };
      const refusal = url.searchParams.get('error');
      if (refusal !== null) {
        if (refusal === 'access_denied') return back('cancelled');
        // The platform's own error name, only when it looks like one.
        return back('failed', /^[a-z_]{1,40}$/.test(refusal) ? { refusal } : {});
      }
      if (!deps.platform) return back('unavailable');
      const code = url.searchParams.get('code');
      if (!code) return back('failed');

      let account: ProvedAccount;
      try {
        account = await deps.platform.account(code, state.nonce, log);
      } catch (error) {
        log.warn({ err: error, event }, 'the platform did not give the account');
        return back('failed');
      }
      if (!account.email) return back('no_email');

      let signedIn: SignedInPerson | null;
      try {
        const person = { ...account, email: account.email, provider, now };
        const requestId = acceptRequestId(request.headers.get(REQUEST_ID_HEADER));
        signedIn = await signIn(deps, state, person, requestId);
      } catch (error) {
        if (error instanceof ChannelTakenError) return back('channel_taken');
        if (error instanceof ClosedAccountError) return back('closed');
        if (error instanceof SignupsClosedError) return back('not_open');
        throw error;
      }
      if (!signedIn) return back('no_account');
      const { userId, newCreator, reopened, referred, next } = signedIn;
      const { setCookie } = await startSession(
        request,
        { userId, method: provider },
        deps.sessions,
      );
      // An invite that was carried here and not recorded shows, for when somebody asks after it.
      const invite = state.inviterId ? { invite: referred ? 'recorded' : 'refused' } : {};
      log.info({ event, outcome: 'signed_in', newCreator, reopened, ...invite }, 'signed in');
      return redirect(next, [setCookie, clear]);
    },
  };
}
