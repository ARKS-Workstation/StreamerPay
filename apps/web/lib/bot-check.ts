import {
  loadEnvironment,
  TURNSTILE_ORIGIN,
  turnstileEnvironmentSchema,
  type TurnstileEnvironment,
} from '@sp/config';
import { notifyListOpen } from '@sp/db';
import type postgres from 'postgres';

import { webSql } from './db';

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
