import { CODE_COOKIE_SECONDS } from '@sp/config';
import { usableCodes } from '@sp/db';
import {
  clearCodeCookie,
  CODE_PARAM,
  gameSlugOf,
  keepsItsPlace,
  readCodeCookie,
  readCreatorCode,
  readTrackingTag,
  serializeCodeCookie,
  TAG_PARAM,
  type AppliedCode,
  type CodeLink,
} from '@sp/domain';
import type postgres from 'postgres';

import { webSql } from './db';
import { readFormBody } from './http';
import { oneParam } from './join';
import { sameSitePath } from './paths';
import type { HeaderSource } from './session';
import { withRateLimit, type RateLimitOptions } from './rate-limit';

/**
 * Creator codes in the store (plan 6.1 step 1, 6.2, T9 to T11). A link applies its code: the proxy
 * asks `followCodeLink` and sets the cookie on the page's own answer, so the address keeps the
 * code and a link copied from it still works. The pages read the cookie, and the database decides
 * each time whether that code can still be used. The cookie only fills in the order, where the
 * code is checked again and decides the commission.
 */

/** The code a request carries, if a buyer can use it now. */
export async function currentCode(
  headers: HeaderSource,
  sql: postgres.Sql = webSql(),
): Promise<AppliedCode | null> {
  const carried = readCodeCookie(headers.get('cookie'));
  if (!carried) return null;
  const [usable] = await usableCodes(sql, [carried.code]);
  return usable ? carried : null;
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

/**
 * The code a streamer's link applies (T10): the one in `?code=`, once somebody opens a game's
 * page with it. Null when nothing changes: no code, one that can't be used, or another
 * streamer's while a code from a link holds its place (T11). The page says which of these it was.
 */
export async function followCodeLink(
  request: Request,
  sql: () => postgres.Sql = webSql,
): Promise<AppliedCode | null> {
  const { pathname, searchParams } = new URL(request.url);
  if (!gameSlugOf(pathname) || !searchParams.has(CODE_PARAM) || !opensPage(request)) return null;
  const only = (name: string) => {
    const values = searchParams.getAll(name);
    return values.length === 1 ? values[0] : null;
  };
  const code = readCreatorCode(only(CODE_PARAM));
  if (!code) return null;
  const carried = readCodeCookie(request.headers.get('cookie'));
  const usable = await usableCodes(sql(), carried ? [code, carried.code] : [code]);
  const linked = usable.find((one) => one.code === code);
  if (!linked) return null;
  const held = carried && usable.find((one) => one.code === carried.code);
  if (keepsItsPlace(held ? { ...held, source: carried.source } : null, linked)) return null;
  return { code, source: 'link', tag: readTrackingTag(only(TAG_PARAM)) };
}

/** Everything a game's page shows about codes (design 7.2 Price block). */
export interface PageCode {
  /** The code that gives the discount. */
  applied: AppliedCode | null;
  /** The code the address brings when that is not the one applied. */
  brought:
    | {
        /**
         * Nobody can use it, whatever was written. A suspended streamer's code is said to not
         * exist: the suspension is between them and us.
         */
        usable: false;
        written: string;
        by: AppliedCode['source'];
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
  sql: postgres.Sql = webSql(),
): Promise<PageCode> {
  const carried = readCodeCookie(headers.get('cookie'));
  const inLink = oneParam(search[CODE_PARAM])?.trim();
  const written = inLink || oneParam(search[TYPED_PARAM])?.trim();
  const brought = readCreatorCode(written);
  const usable = await usableCodes(
    sql,
    [carried?.code, brought].filter((code) => typeof code === 'string'),
  );
  const held = usable.find((one) => one.code === carried?.code);
  const applied = held ? carried : null;
  if (!written) return { applied, brought: null };
  const found = usable.find((one) => one.code === brought);
  if (!found) {
    const by = inLink ? 'link' : 'typed';
    return { applied, brought: { usable: false, written: written.slice(0, WRITTEN_MAX), by } };
  }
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

/** `path` leading to one part of its page, in place of any fragment it has. */
const leadingTo = (path: string, id: string): string => `${path.split('#', 1)[0]}#${id}`;

/** `path` with `?typed=<what was written>`, leading to the field to correct it in. */
function sayUnknown(path: string, written: string): string {
  const [page = '/'] = path.split('#', 1);
  const query = new URLSearchParams({ [TYPED_PARAM]: written.slice(0, WRITTEN_MAX) });
  return leadingTo(`${page}${page.includes('?') ? '&' : '?'}${query}`, CODE_FIELD_ID);
}

export interface CodeDeps {
  sql: postgres.Sql;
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
export function codeRoutes(
  getDeps: () => CodeDeps = () => ({ sql: webSql() }),
  limits: RateLimitOptions = {},
) {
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
        const usable = await usableCodes(
          getDeps().sql,
          [code, carried?.code].filter((one) => typeof one === 'string'),
        );
        const typed = usable.find((one) => one.code === code);
        if (!typed) return goTo(sayUnknown(page, written));
        const held = carried && usable.find((one) => one.code === carried.code);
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
     */
    remove: async (request: Request): Promise<Response> => {
      const form = await readFormBody(request, 2048);
      if (!form.ok) return form.response;
      const page = sameSitePath(form.value.get('returnTo'));
      return goTo(leadingTo(page, PRICE_ID), clearCodeCookie());
    },
  };
}
