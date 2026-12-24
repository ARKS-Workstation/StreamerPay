import { saveEmailPreferences, unsubscribeAddress } from '@sp/db';
import {
  loadKeyrings,
  PREFERENCE_CATEGORIES,
  PREFERENCES_PATH,
  readUnsubscribeToken,
  UNSUBSCRIBE_PAGE_PATH,
  type Keyring,
} from '@sp/domain';
import type postgres from 'postgres';

import { webSql } from './db';
import { errorResponse, readFormBody } from './http';

/**
 * Unsubscribe links (plan 3.7, 11.2, AT-42; design 7.3). The link itself is the permission: a
 * sealed token naming one address, no sign-in. Unsubscribing is never rate limited, so it always
 * works.
 */
export interface UnsubscribeDeps {
  sql: postgres.Sql;
  sealing: Keyring;
  clock?: () => Date;
}

let sealing: Keyring | undefined;

const webUnsubscribeDeps = (): UnsubscribeDeps => {
  sealing ??= loadKeyrings().sealing;
  return { sql: webSql(), sealing };
};

/** The address an unsubscribe link was made for, or null for a link that is not one of ours. */
export function unsubscribeEmail(
  token: string | null | undefined,
  deps: Pick<UnsubscribeDeps, 'sealing'> = webUnsubscribeDeps(),
): string | null {
  return readUnsubscribeToken(deps.sealing, token);
}

/** A page's `t` search parameter, when there is exactly one. */
export function tokenParam(value: string | string[] | undefined): string | null {
  return typeof value === 'string' ? value : null;
}

/** `?t=<token>` for a link back to one of the unsubscribe pages. */
export const tokenQuery = (token: string | null): string =>
  token ? `?t=${encodeURIComponent(token)}` : '';

/** A 303 to a page on this site, never stored. */
function seeOther(path: string): Response {
  return new Response(null, {
    status: 303,
    headers: { Location: path, 'Cache-Control': 'no-store' },
  });
}

/** The unsubscribe route handlers, for `app/(public)/unsubscribe`. */
export function unsubscribeRoutes(getDeps: () => UnsubscribeDeps = webUnsubscribeDeps) {
  const now = (deps: UnsubscribeDeps) => (deps.clock ?? (() => new Date()))();

  return {
    /**
     * POST `t` from the page's "Unsubscribe" button: unsubscribes the address and opens the
     * preferences. The proxy has already refused a post from another origin (CSRF).
     */
    confirm: async (request: Request): Promise<Response> => {
      const deps = getDeps();
      const form = await readFormBody(request, 2048);
      if (!form.ok) return form.response;
      const token = form.value.get('t');
      const email = unsubscribeEmail(token, deps);
      // The page explains a link that is not ours.
      if (!email) return seeOther(UNSUBSCRIBE_PAGE_PATH);
      await unsubscribeAddress(deps.sql, email, { source: 'unsubscribe_link', now: now(deps) });
      return seeOther(`${PREFERENCES_PATH}${tokenQuery(token)}`);
    },

    /**
     * One-click unsubscribe (RFC 8058): the mail provider POSTs `List-Unsubscribe=One-Click` to
     * the URL in the `List-Unsubscribe` header, from its own servers, so the request carries no
     * origin; the proxy lets this path through its CSRF check. The address is unsubscribed before
     * the answer, a plain 200 (the RFC allows no redirect). The body is not needed and not read.
     */
    oneClick: async (request: Request): Promise<Response> => {
      const deps = getDeps();
      const token = new URL(request.url).searchParams.get('t');
      const email = unsubscribeEmail(token, deps);
      if (!email) {
        return errorResponse(request, 404, 'not_found', 'This unsubscribe link is not valid.');
      }
      await unsubscribeAddress(deps.sql, email, { source: 'one_click', now: now(deps) });
      return new Response(null, { status: 200, headers: { 'Cache-Control': 'no-store' } });
    },

    /** A GET of the one-click URL never unsubscribes (link scanners follow links). */
    oneClickGet: (request: Request): Response => {
      const token = new URL(request.url).searchParams.get('t');
      return seeOther(`${UNSUBSCRIBE_PAGE_PATH}${tokenQuery(token)}`);
    },

    /**
     * POST `t` and the switches from the preferences page: a switch that is on is in the form, one
     * that is off is not, and `was` names those that were on when the page was opened. Only what
     * the person changed is saved, so a page left open never undoes what they chose elsewhere
     * since. It never lifts a suppression for a bounce, a complaint or a founder's stop.
     */
    savePreferences: async (request: Request): Promise<Response> => {
      const deps = getDeps();
      const form = await readFormBody(request, 2048);
      if (!form.ok) return form.response;
      const token = form.value.get('t');
      const email = unsubscribeEmail(token, deps);
      if (!email) return seeOther(UNSUBSCRIBE_PAGE_PATH);
      const was = form.value.get('was')?.split(' ');
      const changed = PREFERENCE_CATEGORIES.map((name) => [name, form.value.has(name)] as const)
        // Without `was`, every switch is saved as it was sent.
        .filter(([name, on]) => was?.includes(name) !== on);
      await saveEmailPreferences(deps.sql, email, Object.fromEntries(changed), now(deps));
      return seeOther(`${PREFERENCES_PATH}${tokenQuery(token)}&saved=1`);
    },
  };
}
