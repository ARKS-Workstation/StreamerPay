import { recordJoinClick } from '@sp/db';
import { JOIN_PATH, loadKeyrings, readLeadToken, type Keyring } from '@sp/domain';
import type postgres from 'postgres';

import { webSql } from './db';
import { errorResponse, readFormBody } from './http';
import { requestLogger } from './log';

/**
 * `/join` (plan 11.2, T31, design 7.3): the page every lead email's button leads to, and the
 * header's "For streamers". Opening it records nothing, because link scanners open links; a
 * press of one of its sign-in buttons posts to `/join/start`, which records the press
 * (`lead.join_clicked`) and goes on to that platform's sign-in, carrying the lead token and any
 * referral code. The lead is engaged when that sign-in completes (11.7: `recordLeadEngaged`, from
 * the OAuth callback).
 */
export const JOIN_START_PATH = `${JOIN_PATH}/start`;

/**
 * Where a press lands: our own page, which moves on to the platform's sign-in by a meta refresh.
 * A form's submission and every redirect after it must stay on our origin (CSP form-action
 * 'self'), and a platform's sign-in passes through hosts of its own (Twitch sends a signed-out
 * visitor on to www.twitch.tv/login); ending the form here keeps both true.
 */
export const JOIN_GO_PATH = `${JOIN_PATH}/go`;

/** The YouTube channel check, after a Google sign-in (plan 9.1, design 7.3). */
export const CHANNEL_CHECK_PATH = `${JOIN_PATH}/channel`;

/** The terms screen with the new code, the last step of a sign-up (plan 9.1, design 7.3). */
export const TERMS_PATH = `${JOIN_PATH}/terms`;

/** The creator dashboard, where every finished sign-in ends. */
export const DASHBOARD_PATH = '/dashboard';

/** The hand-over page for a press: the platform, and the token and code to carry on. */
export function joinGo(
  provider: JoinProvider,
  carried: { token: string | null; ref: string | null },
): string {
  const query = new URLSearchParams({ provider });
  if (carried.token) query.set('t', carried.token);
  if (carried.ref) query.set('ref', carried.ref);
  return `${JOIN_GO_PATH}?${query.toString()}`;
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
 * A referral code as `/join?ref=` carries it (T49, P26): a creator code (3 to 20 capitals,
 * digits or underscores, P13), in capitals; anything else is dropped. Who it belongs to is read
 * at sign-up (M1b.12).
 */
export function referralCode(value: string | null | undefined): string | null {
  const code = (value ?? '').trim().toUpperCase();
  return /^[A-Z0-9_]{3,20}$/.test(code) ? code : null;
}

/** The page's `t` or `ref`, when it is given exactly once. */
export const oneParam = (value: string | string[] | undefined): string | null =>
  typeof value === 'string' ? value : null;

/** The sign-in start for a platform, with the lead token and the referral code it carries on. */
export function signInStart(
  provider: JoinProvider,
  carried: { token: string | null; ref: string | null },
): string {
  const query = new URLSearchParams();
  if (carried.token) query.set('t', carried.token);
  if (carried.ref) query.set('ref', carried.ref);
  const search = query.toString();
  return `${SIGN_IN_START_PATH[provider]}${search ? `?${search}` : ''}`;
}

export interface JoinDeps {
  sql: postgres.Sql;
  sealing: Keyring;
  clock?: () => Date;
}

let sealing: Keyring | undefined;

const webJoinDeps = (): JoinDeps => {
  sealing ??= loadKeyrings().sealing;
  return { sql: webSql(), sealing };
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
     * ignored, so a forwarded or mangled link still signs in. The proxy has already refused a post
     * from another origin (CSRF). Answers a 303 to `/join/go`, which starts the platform's
     * sign-in.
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
            ref: referralCode(form.value.get('ref')),
          }),
          'Cache-Control': 'no-store',
        },
      });
    },
  };
}
