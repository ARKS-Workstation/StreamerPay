import { CODE_COOKIE_SECONDS } from '@sp/config';
import {
  creatorOf,
  creatorPageCode,
  usableCodes,
  type SessionStore,
  type UsableCode,
} from '@sp/db';
import {
  clearCodeCookie,
  CODE_PARAM,
  keepsItsPlace,
  readCodeCookie,
  readCreatorCode,
  readStreamerLink,
  readTrackingTag,
  serializeCodeCookie,
  TAG_PARAM,
  type AppliedCode,
  type CodeLink,
} from '@sp/domain';
import type postgres from 'postgres';

import { webSessionStore, webSql } from './db';
import { readFormBody } from './http';
import { oneParam } from './join';
import { sameSitePath } from './paths';
import { withRateLimit, type RateLimitOptions } from './rate-limit';
import { currentSession, type HeaderSource } from './session';

/**
 * Creator codes in the store (plan 6.1 step 1, 6.2, T9 to T11). A link applies its code: the proxy
 * asks `followCodeLink` and sets the cookie on the page's own answer, so the address keeps the
 * code and a link copied from it still works. The pages read the cookie, and the database decides
 * each time whether that code can still be used. The cookie only fills in the order, where the
 * code is checked again and decides the commission.
 *
 * A streamer cannot buy with a code of their own (6.2). To the streamer who is signed in it is a
 * code that cannot be used, wherever it comes from: it gives no discount, takes no other code's
 * place and holds none.
 */
export interface CodeDeps {
  sql: postgres.Sql;
  sessions: SessionStore;
}

const webDeps = (): CodeDeps => ({ sql: webSql(), sessions: webSessionStore() });

/** The streamer who is signed in, by `creators.id`; null for everybody else. */
export async function readingCreator(
  headers: HeaderSource,
  { sql, sessions }: CodeDeps = webDeps(),
): Promise<string | null> {
  const session = await currentSession(headers, sessions);
  return session && creatorOf(sql, session.userId);
}

/** The code a browser carries: its `creator_codes.id`, and whose it is. */
export interface HeldCode extends AppliedCode, Pick<UsableCode, 'id' | 'creatorId'> {
  /** The streamer's own who is signed in: they pay the full price. */
  own: boolean;
}

/** The code a request carries, if buyers can use it now. */
export async function heldCode(
  headers: HeaderSource,
  deps: CodeDeps = webDeps(),
): Promise<HeldCode | null> {
  const carried = readCodeCookie(headers.get('cookie'));
  if (!carried) return null;
  const [[usable], reader] = await Promise.all([
    usableCodes(deps.sql, [carried.code]),
    readingCreator(headers, deps),
  ]);
  if (!usable) return null;
  const { id, creatorId } = usable;
  return { ...carried, id, creatorId, own: creatorId === reader };
}

/** The code that applies for whoever sends the request: one they carry, and not their own. */
export async function currentCode(
  headers: HeaderSource,
  deps: CodeDeps = webDeps(),
): Promise<HeldCode | null> {
  const held = await heldCode(headers, deps);
  return held && !held.own ? held : null;
}

/**
 * Whether a person's browser is opening the page at this address: not a script's request, a
 * frame, a picture or one of the router's own. Safari before 16.4 says none of that; asking for
 * HTML is all it can be told by.
 */
export function opensPage(request: Pick<Request, 'method' | 'headers'>): boolean {
  if (request.method !== 'GET') return false;
  const destination = request.headers.get('sec-fetch-dest');
  if (destination === null) return (request.headers.get('accept') ?? '').includes('text/html');
  return destination === 'document';
}

/** A streamer's link that somebody opened. */
export interface FollowedLink {
  /** The link's own code, whichever one the buyer goes on with: a visit counts for it (9.3). */
  code: UsableCode;
  /** Its `&s=` tag. */
  tag: string | null;
  /** The game whose page it leads to; null for the streamer's own page. */
  gameSlug: string | null;
  /**
   * What the browser carries from now on. Null when it stays as it was: with another streamer's
   * code, which came from a link and so holds its place (T11), or because this one is the
   * reader's own.
   */
  applied: AppliedCode | null;
}

/**
 * The streamer's link a request follows (T10), once somebody opens the page it leads to: a game's
 * page with `?code=`, or the streamer's own, `/c/<handle>`, whose code is their primary one. Null
 * for every other request, and for a link whose code can't be used; the page says so.
 */
export async function followCodeLink(
  request: Request,
  getDeps: () => CodeDeps = webDeps,
): Promise<FollowedLink | null> {
  const link = opensPage(request) ? readStreamerLink(new URL(request.url)) : null;
  if (!link) return null;
  const { gameSlug, code: written, handle, tag } = link;
  const { headers } = request;
  const carried = readCodeCookie(headers.get('cookie'));
  const deps = getDeps();
  const [usable, ofPage, reader] = await Promise.all([
    usableCodes(
      deps.sql,
      [written, carried?.code].filter((code) => typeof code === 'string'),
    ),
    handle ? creatorPageCode(deps.sql, handle) : null,
    readingCreator(headers, deps),
  ]);
  const code = ofPage ?? usable.find((one) => one.code === written);
  if (!code) return null;
  if (code.creatorId === reader) return { code, tag, gameSlug, applied: null };
  const held =
    carried && usable.find((one) => one.code === carried.code && one.creatorId !== reader);
  const stays = keepsItsPlace(held ? { ...held, source: carried.source } : null, code);
  return { code, tag, gameSlug, applied: stays ? null : { code: code.code, source: 'link', tag } };
}

/** Everything a game's page shows about codes (design 7.2 Price block). */
export interface PageCode {
  /** The code that gives the discount. */
  applied: AppliedCode | null;
  /** The code the address brings when that is not the one applied. */
  brought:
    | {
        usable: false;
        /**
         * `unknown`: nobody can use it, whatever was written. A suspended streamer's code is said
         * to not exist: the suspension is between them and us. `own`: it is the reader's own.
         */
        why: 'unknown' | 'own';
        written: string;
        /** `held`: the browser has carried their own code since before they signed in. */
        by: AppliedCode['source'] | 'held';
      }
    | {
        /** Another streamer's, which only the buyer's own hand can put in its place (T11). */
        usable: true;
        link: CodeLink;
      }
    | null;
}

/** The address a code that could not be used is sent back to: `?typed=MAYAA`. */
export const TYPED_PARAM = 'typed';

/** Longer than any code: enough to show someone what they wrote. */
const WRITTEN_MAX = 40;

/** Reads the state of codes for a game's page from its cookie and its address. */
export async function pageCode(
  headers: HeaderSource,
  search: Readonly<Record<string, string | string[] | undefined>>,
  deps: CodeDeps = webDeps(),
): Promise<PageCode> {
  const carried = readCodeCookie(headers.get('cookie'));
  const inLink = oneParam(search[CODE_PARAM])?.trim();
  const written = inLink || oneParam(search[TYPED_PARAM])?.trim();
  const brought = readCreatorCode(written);
  const codes = [carried?.code, brought].filter((code) => typeof code === 'string');
  const [usable, reader] = await Promise.all([
    usableCodes(deps.sql, codes),
    codes.length > 0 ? readingCreator(headers, deps) : null,
  ]);
  const held = usable.find((one) => one.code === carried?.code);
  const refused = (why: 'unknown' | 'own', written: string, by: 'link' | 'typed' | 'held') =>
    ({ usable: false, why, written, by }) as const;
  const applied = held && held.creatorId !== reader ? carried : null;
  if (!written) {
    return { applied, brought: held && !applied ? refused('own', held.code, 'held') : null };
  }
  const by = inLink ? 'link' : 'typed';
  const found = usable.find((one) => one.code === brought);
  if (!found) return { applied, brought: refused('unknown', written.slice(0, WRITTEN_MAX), by) };
  if (found.creatorId === reader) return { applied, brought: refused('own', found.code, by) };
  // Applied already, by itself or as another code of the same streamer; or a typed code that can
  // be used after all, which is nothing to say.
  if (!inLink || found.creatorId === held?.creatorId) return { applied, brought: null };
  return {
    applied,
    brought: {
      usable: true,
      link: { code: found.code, tag: readTrackingTag(oneParam(search[TAG_PARAM])) },
    },
  };
}

/** The code field's own id: an address that ends in it leads there and puts the cursor in it. */
export const CODE_FIELD_ID = 'creator-code';

/** The price block's id: where a changed price is shown. */
export const PRICE_ID = 'price';

/** The id of the banner that says which code applies, on a streamer's own page. */
export const CODE_BANNER_ID = 'code';

/** `path` leading to one part of its page, in place of any fragment it has. */
const leadingTo = (path: string, id: string): string => `${path.split('#', 1)[0]}#${id}`;

/** `path` with `?typed=<what was written>`, leading to the field, which says what is wrong. */
function sayRefused(path: string, written: string): string {
  const [page = '/'] = path.split('#', 1);
  const query = new URLSearchParams({ [TYPED_PARAM]: written.slice(0, WRITTEN_MAX) });
  return leadingTo(`${page}${page.includes('?') ? '&' : '?'}${query}`, CODE_FIELD_ID);
}

const goTo = (path: string, setCookie?: string): Response =>
  new Response(null, {
    status: 303,
    headers: {
      Location: path,
      'Cache-Control': 'no-store',
      ...(setCookie ? { 'Set-Cookie': setCookie } : {}),
    },
  });

/**
 * The store's two code buttons: plain forms, so they work without JavaScript, that answer with a
 * 303 to the page in `returnTo`. The proxy has already refused a post from another origin.
 */
export function codeRoutes(getDeps: () => CodeDeps = webDeps, limits: RateLimitOptions = {}) {
  return {
    /**
     * POST `code` and `returnTo`: a code typed by hand. While a link's code holds its place the
     * page has no such field, and a post that comes anyway, from an extension for instance,
     * changes nothing (T11).
     */
    apply: withRateLimit(
      'code.apply',
      async (request: Request): Promise<Response> => {
        const form = await readFormBody(request, 2048);
        if (!form.ok) return form.response;
        const page = sameSitePath(form.value.get('returnTo'));
        const written = (form.value.get('code') ?? '').trim();
        const code = readCreatorCode(written);
        const carried = readCodeCookie(request.headers.get('cookie'));
        const deps = getDeps();
        const [usable, reader] = await Promise.all([
          usableCodes(
            deps.sql,
            [code, carried?.code].filter((one) => typeof one === 'string'),
          ),
          readingCreator(request.headers, deps),
        ]);
        const others = usable.filter((one) => one.creatorId !== reader);
        const typed = others.find((one) => one.code === code);
        if (!typed) return goTo(sayRefused(page, written));
        const held = carried && others.find((one) => one.code === carried.code);
        if (held && carried.source === 'link') return goTo(leadingTo(page, PRICE_ID));
        return goTo(
          leadingTo(page, PRICE_ID),
          serializeCodeCookie(
            { code: typed.code, source: 'typed', tag: null },
            CODE_COOKIE_SECONDS,
          ),
        );
      },
      limits,
    ),

    /**
     * POST `returnTo`: "Remove code", the buyer's own hand (T11). With a streamer's link in
     * `returnTo` it is "Use ALEX instead": the link is followed again, with nothing in its way.
     * It leads to the price, or to the part of the page that `returnTo` names itself.
     */
    remove: async (request: Request): Promise<Response> => {
      const form = await readFormBody(request, 2048);
      if (!form.ok) return form.response;
      const page = sameSitePath(form.value.get('returnTo'));
      return goTo(page.includes('#') ? page : leadingTo(page, PRICE_ID), clearCodeCookie());
    },
  };
}
