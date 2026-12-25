import {
  loadEnvironment,
  TURNSTILE_ORIGIN,
  turnstileEnvironmentSchema,
  type TurnstileEnvironment,
} from '@sp/config';
import { gameOnSale, notifyListOpen, type SessionStore } from '@sp/db';
import { ACCOUNT_PATH, ACTIVATE_PATH, checkoutSlugOf, LIBRARY_PATH } from '@sp/domain';
import type postgres from 'postgres';

import { isThankYou } from './checkout-paths';
import { webSessionStore, webSql } from './db';
import { ASK_PATH, CONTACT_PATH } from './paths';
import { takesPayments } from './sales';
import { currentSession, type HeaderSource } from './session';

/**
 * The bot check on our public forms (plan 3.10): Cloudflare Turnstile, invisible. Its script loads
 * only once somebody starts to fill in a form, and only on a page that has one.
 */

/** What a page needs to run the check. The browser gets all of it, so nothing in it is secret. */
export interface BotCheckWidget {
  siteKey: string;
  /** Cloudflare's script, always from its own address. It draws nothing until it is asked to. */
  script: string;
}

let settings: TurnstileEnvironment | undefined;

/** The owners' Turnstile keys, read once. */
export function turnstileSettings(): TurnstileEnvironment {
  settings ??= loadEnvironment(turnstileEnvironmentSchema);
  return settings;
}

/** Where the script and the frame it runs in come from. */
const botCheckOrigin = (): string =>
  new URL(turnstileSettings().TURNSTILE_ORIGIN ?? TURNSTILE_ORIGIN).origin;

/** Null where no keys are set, which production does not allow: a form then says it is not open. */
export function botCheckWidget(): BotCheckWidget | null {
  const siteKey = turnstileSettings().TURNSTILE_SITE_KEY;
  if (!siteKey) return null;
  return { siteKey, script: `${botCheckOrigin()}/turnstile/v0/api.js?render=explicit` };
}

/**
 * What the policy of a game's page opens for: the bot check's origin while the page has the
 * notify-me form, which is until the game launches, and nothing after that.
 */
export async function gamePageBotCheck(
  slug: string,
  sql: () => postgres.Sql = webSql,
): Promise<string | null> {
  if (!botCheckWidget()) return null;
  return (await notifyListOpen(sql(), slug)) ? botCheckOrigin() : null;
}

/**
 * What the policy of a page that signs people in by email opens for: the bot check's origin on
 * `/activate`, where somebody who is signed in can change accounts too, and until they are signed in
 * on their account's page and in the library, on the support form, before the AI assistant, on the
 * page after a payment and on the checkout of a game that is sold. It does not ask whether a founder
 * has paused the sales: the switch reaches the page and this policy up to five seconds apart, and a
 * form whose check cannot run is worse than an opening that nothing uses.
 */
export async function emailSignInBotCheck(
  pathname: string,
  headers: HeaderSource,
  deps: { sql: () => postgres.Sql; sessions: () => SessionStore } = {
    sql: webSql,
    sessions: webSessionStore,
  },
): Promise<string | null> {
  if (!botCheckWidget()) return null;
  if (pathname === ACTIVATE_PATH) return botCheckOrigin();
  const slug = checkoutSlugOf(pathname);
  const always =
    [ACCOUNT_PATH, LIBRARY_PATH, ASK_PATH, CONTACT_PATH].includes(pathname) ||
    pathname.startsWith(`${CONTACT_PATH}/`) ||
    isThankYou(pathname);
  if (!always && !(slug && takesPayments())) return null;
  if (await currentSession(headers, deps.sessions())) return null;
  return always || (slug && (await gameOnSale(deps.sql(), slug))) ? botCheckOrigin() : null;
}
