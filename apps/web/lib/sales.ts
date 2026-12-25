import { loadEnvironment, stripeEnvironmentSchema, type StripeEnvironment } from '@sp/config';
import { copyOf, type Copy, type SessionStore, type SwitchReader } from '@sp/db';
import type postgres from 'postgres';

import { webSessionStore, webSql, webSwitches } from './db';
import { currentSession, type HeaderSource } from './session';

/**
 * Whether a game that is on sale can be bought right now (plan 6.1 step 5, 14.2):
 * - `paused`: a founder has its switch off, `checkout:<slug>`. A game without a switch counts as
 *   paused, since the migration that adds a game brings its switch.
 * - `closed`: this site has no Stripe key, so it cannot take a payment at all.
 *
 * The page says it, and the server asks again before it opens a payment page.
 */
export type SaleState = 'open' | 'paused' | 'closed';

let settings: StripeEnvironment | undefined;

/** The owners' Stripe key, read once. */
export const stripeSettings = (): StripeEnvironment =>
  (settings ??= loadEnvironment(stripeEnvironmentSchema));

/** Whether this site can take a payment: it has a Stripe key. */
export const takesPayments = (): boolean => stripeSettings().STRIPE_SECRET_KEY !== undefined;

export async function saleState(
  slug: string,
  switches: () => SwitchReader = webSwitches,
): Promise<SaleState> {
  if (!takesPayments()) return 'closed';
  return (await switches().isPaused(`checkout:${slug}`)) ? 'paused' : 'open';
}

/** What a game's page needs to know of whoever reads it before it offers them the game. */
export interface Offer {
  state: SaleState;
  /** The copy they have already. */
  copy: Copy | null;
}

export async function offerTo(
  headers: HeaderSource,
  slug: string,
  deps: { sql: postgres.Sql; sessions: SessionStore; switches: () => SwitchReader } = {
    sql: webSql(),
    sessions: webSessionStore(),
    switches: webSwitches,
  },
): Promise<Offer> {
  const copy = async () => {
    const session = await currentSession(headers, deps.sessions);
    return session && copyOf(deps.sql, session.userId, slug);
  };
  const [state, theirs] = await Promise.all([saleState(slug, deps.switches), copy()]);
  return { state, copy: theirs };
}
