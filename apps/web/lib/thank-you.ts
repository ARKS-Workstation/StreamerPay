import { boughtCopy, checkoutOrder, syncWithFacts, type BoughtCopy } from '@sp/db';
import { acceptRequestId, REQUEST_ID_HEADER } from '@sp/domain';

import { checkoutDeps, gameOfAddress, type CheckoutDeps } from './checkout';
import { errorResponse } from './http';
import { requestLogger } from './log';
import { currentSession, type HeaderSource } from './session';

/**
 * How the order stands of somebody who is back from Stripe's page (plan 6.1 step 7, design 7.2 Order
 * status). Our word for it comes from Stripe's own answer, asked as the page opens, or from its
 * event if that was faster: the page never claims a payment because of how somebody got here.
 */
export type OrderStanding =
  /** It is theirs. */
  | { state: 'paid'; copy: BoughtCopy }
  /** It was theirs, and is on hold or given back since then: their library says which. */
  | { state: 'over' }
  /** Stripe has not said yet that the money is there. */
  | { state: 'confirming' }
  /** The page they had is still open, so there is something to pay first. */
  | { state: 'unpaid' }
  | { state: 'expired' }
  /** The money never came. */
  | { state: 'failed' };

/** For how long a page waits for Stripe before it opens without an answer, and asks again. */
const PATIENCE_MS = 3_000;

/** The standing of a buyer's order for a game; null when they have none. */
export async function orderStanding(
  headers: HeaderSource,
  userId: string,
  slug: string,
  deps: CheckoutDeps = checkoutDeps(),
  patienceMs = PATIENCE_MS,
): Promise<OrderStanding | null> {
  const { sql, stripe } = deps;
  const order = await checkoutOrder(sql, userId, slug);
  if (order?.status !== 'created') return order && standingOf(deps, order);
  const { checkoutId } = order;
  // Between two tries at paying it has no page: the one they paid on says so in a moment.
  if (!checkoutId || !stripe) return { state: 'confirming' };

  const log = requestLogger(headers, deps.logger);
  const synced = syncWithFacts(
    { sql, stripe, queue: await deps.queue(), ...(deps.clock ? { clock: deps.clock } : {}) },
    { checkoutId },
    acceptRequestId(headers.get(REQUEST_ID_HEADER)),
  ).catch((error: unknown) => {
    log.warn({ event: 'checkout.sync_failed', err: error }, 'an order waits for its event');
    return null;
  });
  const enough = new Promise<null>((resolve) => {
    setTimeout(() => resolve(null), patienceMs);
  });
  const answered = await Promise.race([synced, enough]);
  if (answered?.facts?.checkout.status === 'open') return { state: 'unpaid' };
  const now = await checkoutOrder(sql, userId, slug);
  return now && standingOf(deps, now);
}

async function standingOf(
  { sql }: Pick<CheckoutDeps, 'sql'>,
  { id, status }: NonNullable<Awaited<ReturnType<typeof checkoutOrder>>>,
): Promise<OrderStanding> {
  switch (status) {
    case 'created':
      return { state: 'confirming' };
    case 'expired':
    case 'failed':
      return { state: status };
    default: {
      const copy = await boughtCopy(sql, id);
      return copy ? { state: 'paid', copy } : { state: 'over' };
    }
  }
}

/** What the page that waits asks every few seconds. */
export interface StandingAnswer {
  state: OrderStanding['state'] | 'none';
}

/** POST from the page while it waits: how the order stands now, for the person who is signed in. */
export function standingRoute(getDeps: () => CheckoutDeps = checkoutDeps) {
  return async (request: Request, rawSlug: string): Promise<Response> => {
    const slug = gameOfAddress(rawSlug);
    if (!slug) return errorResponse(request, 404, 'not_found', 'There is no such game.');
    const deps = getDeps();
    const session = await currentSession(request.headers, deps.sessions);
    if (!session) {
      return errorResponse(request, 401, 'signed_out', 'You’re signed out. Sign in again.');
    }
    const { userId } = session;
    const limit = await deps.limiter.check(
      'checkout.status',
      { ip: deps.clientIp(request.headers), account: userId },
      deps.clock?.() ?? new Date(),
    );
    // Over the limit it hears nothing new, and asks again later.
    const standing = limit.allowed
      ? await orderStanding(request.headers, userId, slug, deps)
      : ({ state: 'confirming' } as const);
    const answer: StandingAnswer = { state: standing?.state ?? 'none' };
    return Response.json(answer, { headers: { 'Cache-Control': 'no-store' } });
  };
}
