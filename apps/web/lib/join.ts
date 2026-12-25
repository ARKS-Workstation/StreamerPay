import { recordJoinClick } from '@sp/db';
import {
  ACCOUNT_PATH,
  ACTIVATE_PATH,
  fromOwnPage,
  JOIN_PATH,
  LIBRARY_PATH,
  loadKeyrings,
  NEW_ADDRESS_PATH,
  PAYOUT_DETAILS_PATH,
  readCreatorCode,
  readLeadToken,
  REF_PARAM,
  signInReturn,
  type Keyring,
  type SignInReturn,
} from '@sp/domain';
import type postgres from 'postgres';

import { webSql } from './db';
import { webPublicOrigin } from './env';
import { errorResponse, readFormBody } from './http';
import { requestLogger } from './log';
import { ASK_PATH, CONTACT_PATH } from './paths';
import type { HeaderSource } from './session';
import type { SignInProblem } from './sign-in';

/**
 * `/join` (plan 11.2, T31, design 7.3): the page every lead email's button leads to, and the
 * header's "For streamers". Opening it records nothing, because link scanners open links; a
 * press of one of its sign-in buttons posts to `/join/start`, which records the press
 * (`lead.join_clicked`) and goes on to that platform's sign-in, carrying the lead token and the
 * code of who invited them. The lead is engaged when that sign-in completes (11.7:
 * `recordLeadEngaged`, from the OAuth callback).
 */
export const JOIN_START_PATH = `${JOIN_PATH}/start`;

/**
 * Where a press lands: our own page, which moves on to the platform's sign-in by a meta refresh.
 * A form's submission and every redirect after it must stay on our origin (CSP form-action
 * 'self'), and a platform's sign-in passes through hosts of its own (Twitch sends a signed-out
 * visitor on to www.twitch.tv/login); ending the form here keeps both true.
 */
export const JOIN_GO_PATH = `${JOIN_PATH}/go`;

/** The same page for a streamer who came with the code of an email. It says what that opens. */
export const JOIN_BY_CODE_PATH = `${JOIN_PATH}?signin=${'by_code' satisfies SignInProblem}`;

/** The YouTube channel check, after a Google sign-in (plan 9.1, design 7.3). */
export const CHANNEL_CHECK_PATH = `${JOIN_PATH}/channel`;

/** The terms screen with the new code, the last step of a sign-up (plan 9.1, design 7.3). */
export const TERMS_PATH = `${JOIN_PATH}/terms`;

/** The creator dashboard, where every finished sign-in ends. */
export const DASHBOARD_PATH = '/dashboard';

/** The pages that ask for a sign-in of their own, and where each of them is. */
export const RETURN_PATH: Record<SignInReturn, string> = {
  account: ACCOUNT_PATH,
  activate: ACTIVATE_PATH,
  library: LIBRARY_PATH,
  new_address: NEW_ADDRESS_PATH,
  support: CONTACT_PATH,
  ask: ASK_PATH,
  payout_details: PAYOUT_DETAILS_PATH,
};

/** What a press of a sign-in button carries to the platform and back. */
export interface Carried {
  token: string | null;
  /** The code of who invited them (plan 12.1), as `/join?ref=` had it. */
  ref: string | null;
  /** The page that gets the person back, when it was not `/join` that asked. */
  returnTo?: SignInReturn | null;
}

function carry(query: URLSearchParams, { token, ref, returnTo }: Carried): string {
  if (token) query.set('t', token);
  if (ref) query.set(REF_PARAM, ref);
  if (returnTo) query.set('back', returnTo);
  return query.toString();
}

const withQuery = (path: string, query: string): string => (query ? `${path}?${query}` : path);

/** `/join`, as a link with this token and code opens it. */
export const joinPage = (carried: Carried): string =>
  withQuery(JOIN_PATH, carry(new URLSearchParams(), carried));

/** The hand-over page for a press: the platform, and the token and code to carry on. */
export function joinGo(provider: JoinProvider, carried: Carried): string {
  return `${JOIN_GO_PATH}?${carry(new URLSearchParams({ provider }), carried)}`;
}

/** The platforms one signs in with: Twitch, or Google for YouTube creators (plan 9.1). */
export const SIGN_IN_PROVIDERS = ['twitch', 'google'] as const;
export type JoinProvider = (typeof SIGN_IN_PROVIDERS)[number];

/** A platform by name, or null for anything else. */
export const joinProvider = (value: string | null | undefined): JoinProvider | null =>
  SIGN_IN_PROVIDERS.find((p) => p === value) ?? null;

/** How each platform is named on the hand-over page. */
export const PROVIDER_NAME: Record<JoinProvider, string> = { twitch: 'Twitch', google: 'Google' };

/** Where each platform's sign-in starts (Twitch M1a.24, Google M1a.25). */
export const SIGN_IN_START_PATH: Record<JoinProvider, string> = {
  twitch: '/auth/twitch',
  google: '/auth/google',
};

/**
 * Whether this request comes from a press on a page of ours. Who invited somebody is written on
 * `/join`, with what it costs them, and pressing on from there confirms it (Creator Terms 36.6). So
 * nothing after that page takes the code of an invite from anywhere else: an address that skips the
 * page leads back to it.
 */
export const pressedHere = (headers: HeaderSource, origin: string = webPublicOrigin()): boolean =>
  fromOwnPage((name) => headers.get(name), [origin]);

/** The page's `t` or `ref`, when it is given exactly once. */
export const oneParam = (value: string | string[] | undefined): string | null =>
  typeof value === 'string' ? value : null;

/** The sign-in start for a platform, with what it carries on. */
export const signInStart = (provider: JoinProvider, carried: Carried): string =>
  withQuery(SIGN_IN_START_PATH[provider], carry(new URLSearchParams(), carried));

export interface JoinDeps {
  sql: postgres.Sql;
  sealing: Keyring;
  /** PUBLIC_ORIGIN: whose pages are ours. */
  origin: string;
  clock?: () => Date;
}

let sealing: Keyring | undefined;

const webJoinDeps = (): JoinDeps => {
  sealing ??= loadKeyrings().sealing;
  return { sql: webSql(), sealing, origin: webPublicOrigin() };
};

/** The lead and email a `/join` link names, or null for a plain or unreadable link. */
export function joinLead(token: string | null, deps: Pick<JoinDeps, 'sealing'> = webJoinDeps()) {
  return readLeadToken(deps.sealing, token);
}

export function joinRoutes(getDeps: () => JoinDeps = webJoinDeps) {
  return {
    /**
     * POST `provider`, and `t` and `ref` when the page had them: a person pressed a sign-in
     * button. A lead token that reads records the lead's press (once); one that does not is
     * ignored, so a forwarded or mangled link still signs in. Another page than `/join` names
     * itself in `back`, to get the person back. The proxy has already refused a post from another
     * origin (CSRF). Answers a 303 to `/join/go`, which starts the platform's sign-in.
     *
     * A browser that does not say which page it comes from could not say it on the next two steps
     * either, and they would send it back here: its sign-up goes on without the invite, rather than
     * in a circle.
     */
    start: async (request: Request): Promise<Response> => {
      const form = await readFormBody(request, 2048);
      if (!form.ok) return form.response;
      const provider = joinProvider(form.value.get('provider'));
      if (!provider) {
        return errorResponse(request, 400, 'invalid_request', 'Choose Twitch or Google.');
      }
      const deps = getDeps();
      const token = form.value.get('t');
      const lead = joinLead(token, deps);
      if (lead) {
        const outcome = await recordJoinClick(deps.sql, {
          ...lead,
          now: (deps.clock ?? (() => new Date()))(),
        });
        requestLogger(request.headers).info(
          { event: 'join.click', provider, outcome },
          'join button pressed',
        );
      }
      return new Response(null, {
        status: 303,
        headers: {
          Location: joinGo(provider, {
            token: lead ? token : null,
            ref: pressedHere(request.headers, deps.origin)
              ? readCreatorCode(form.value.get(REF_PARAM))
              : null,
            returnTo: signInReturn(form.value.get('back')),
          }),
          'Cache-Control': 'no-store',
        },
      });
    },
  };
}
