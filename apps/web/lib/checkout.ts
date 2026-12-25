import { DEVICE_COOKIE_SECONDS, PRICE_TAX_BEHAVIOR, snapshot, terms } from '@sp/config';
import {
  checkoutOrder,
  keepPaymentPage,
  openOrder,
  syncPayment,
  type OpenOrder,
  type RateLimiter,
  type SessionStore,
  type TransactionalQueue,
} from '@sp/db';
import {
  acceptRequestId,
  checkoutPath,
  deviceHash,
  ipHashCandidates,
  newDeviceId,
  readCodeCookie,
  readDeviceCookie,
  readGameSlug,
  REQUEST_ID_HEADER,
  serializeDeviceCookie,
  WITHDRAWAL_PATH,
  type Keyring,
  type Logger,
  type OrderSnapshot,
} from '@sp/domain';
import { checkoutExpiry, type StripeClient } from '@sp/integrations/stripe';
import type postgres from 'postgres';

import {
  BACK_PARAM,
  isMissing,
  LIVES,
  LIVES_PARAM,
  NOTICE,
  PROBLEM_PARAM,
  PROBLEMS,
  WAIT_PARAM,
  type CheckoutProblem,
  type Lives,
  type MissingAnswer,
} from '../checkout-ui/problems';
import { thankYouPath, toPaymentPath } from './checkout-paths';
import { requestClientIp } from './client-ip';
import { webRateLimiter, webSessionStore, webSql } from './db';
import { webPublicOrigin } from './env';
import { errorResponse, goTo, readFormBody } from './http';
import { oneParam } from './join';
import { LEGAL_PLACES, legalTexts } from './legal';
import { clauseWords, type LegalPlace } from './legal-document';
import { requestLogger } from './log';
import { webMessageQueue } from './message-queue';
import { currentSession, withCookie, type HeaderSource } from './session';
import { webStripe } from './stripe';
import { tooManyTries } from './too-many';
import { webIpHash } from './visits';

/**
 * From the summary to Stripe's payment page and back (plan 6.1 steps 3 to 6, design 7.3). The
 * summary is a plain form. Its button opens the order, which the database decides everything about
 * (`openOrder`), has Stripe make a page to pay it on, and leads there by a page of our own, because
 * a form of ours may end nowhere else (`form-action 'self'`). Whatever goes wrong leads back to the
 * summary, which says what happened and keeps what the buyer has answered.
 */

/** The game that an address below `/checkout` names; null when we sell no such game. */
export function gameOfAddress(rawSlug: string): string | null {
  const slug = readGameSlug(rawSlug);
  return slug && terms.games.some((game) => game.slug === slug) ? slug : null;
}

/** What is asked of Stripe while somebody buys a game. */
export type CheckoutStripe = Pick<
  StripeClient,
  'createCheckout' | 'checkout' | 'expireCheckout' | 'payment' | 'refund'
>;

export interface CheckoutDeps {
  sql: postgres.Sql;
  sessions: SessionStore;
  limiter: RateLimiter;
  /** Takes the emails of an order. */
  queue: () => Promise<TransactionalQueue>;
  /** Null where this site takes no payments. */
  stripe: CheckoutStripe | null;
  /** The IP-hash key (plan 10.6). */
  ipHash: () => Keyring;
  clientIp: (headers: Headers) => string | null;
  /** Our own address, which Stripe sends the buyer back to. */
  origin: string;
  clock?: () => Date;
  logger?: Logger;
}

export const checkoutDeps = (): CheckoutDeps => ({
  sql: webSql(),
  sessions: webSessionStore(),
  limiter: webRateLimiter(),
  queue: webMessageQueue,
  stripe: webStripe(),
  ipHash: webIpHash,
  clientIp: requestClientIp,
  origin: webPublicOrigin(),
});

/** The versions of the texts that the summary names and its button agrees to (Buyer Terms 7.2). */
function agreedTexts(): { legal: OrderSnapshot['legal']; withdrawal: string } {
  const { buyer, 'refund-policy': refundPolicy, eula, withdrawal } = legalTexts();
  return {
    legal: {
      buyerTerms: buyer.version,
      refundPolicy: refundPolicy.version,
      gameLicence: eula.version,
    },
    withdrawal: withdrawal.version,
  };
}

/** What the summary showed, which its form sends back: nobody pays for something they did not see. */
export interface Seen {
  /** In cents, before any tax that is added to it. */
  price: string;
  /** The code that applies; empty without one. */
  code: string;
  /** The versions of our texts. */
  texts: string;
}

/** What the summary says that our texts decide. */
export interface SummaryTexts {
  /** Of the box that buyers in the EU and the UK tick. */
  box: string;
  /** What they can still do after that. */
  refund: string;
  /** That it has to be ticked. */
  tick: string;
  button: string;
  /** What the button does not do yet. */
  next: string;
  /** Where the right to withdraw is explained. */
  rights: string;
  /** What the button agrees to: the Buyer Terms, the Refund Policy and the Game Licence. */
  agreed: readonly [LegalPlace, LegalPlace, LegalPlace];
  /** A lawyer has yet to approve them. */
  drafts: boolean;
}

/** Word for word our Withdrawal Wording, sections 2 and 3, and links to the rest (Buyer Terms 7.2). */
export function summaryTexts(): SummaryTexts {
  const { withdrawal: wording, buyer, 'refund-policy': refundPolicy, eula } = legalTexts();
  return {
    box: clauseWords(wording, '2.1'),
    refund: clauseWords(wording, '2.2'),
    tick: clauseWords(wording, '2.3'),
    button: clauseWords(wording, '3.1'),
    next: clauseWords(wording, '3.2'),
    rights: `${WITHDRAWAL_PATH}#s5`,
    agreed: [LEGAL_PLACES.buyer, LEGAL_PLACES['refund-policy'], LEGAL_PLACES.eula],
    drafts: [wording, buyer, refundPolicy, eula].some(({ status }) => status === 'draft'),
  };
}

const versionsOf = ({ legal, withdrawal }: ReturnType<typeof agreedTexts>): string =>
  [...Object.values(legal), withdrawal].join(' ');

export const seenNow = (priceCents: bigint, code: string | null): Seen => ({
  price: priceCents.toString(),
  code: code ?? '',
  texts: versionsOf(agreedTexts()),
});

const readLives = (written: string | null | undefined): Lives | null =>
  LIVES.find((one) => one === written) ?? null;

/** What a checkout's address says of an earlier try. */
export interface EarlierTry {
  /** The answer that was missing. */
  missing: MissingAnswer | null;
  /** What went wrong after they had answered. */
  notice: string | null;
  /** Where they said they live. */
  lives: Lives | null;
  /** They are back from Stripe's page, and only Stripe knows why. */
  back: boolean;
}

export function earlierTry(
  search: Readonly<Record<string, string | string[] | undefined>>,
): EarlierTry {
  const said = oneParam(search[PROBLEM_PARAM]);
  const problem = PROBLEMS.find((one) => one === said);
  const wait = Number(oneParam(search[WAIT_PARAM]));
  const waitSeconds = Number.isInteger(wait) && wait > 0 ? Math.min(wait, 86_400) : 60;
  const words = (what: CheckoutProblem): string | null => {
    if (isMissing(what)) return null;
    return what === 'limit' ? tooManyTries(waitSeconds) : NOTICE[what];
  };
  return {
    missing: problem && isMissing(problem) ? problem : null,
    notice: problem ? words(problem) : null,
    lives: readLives(oneParam(search[LIVES_PARAM])),
    back: Boolean(oneParam(search[BACK_PARAM])),
  };
}

/** The checkout, with what it has to say and what the buyer has answered. */
function checkoutSaying(slug: string, lives: Lives | null, more: Record<string, string>): string {
  const query = new URLSearchParams({ ...more, ...(lives ? { [LIVES_PARAM]: lives } : {}) });
  return `${checkoutPath(slug)}?${query}`;
}

/**
 * POST from the summary, for the game in the address: `lives`, `consent` from the EU and the UK, and
 * what the page showed (`Seen`). The answer is a redirect, so it works without JavaScript.
 */
export function payRoute(getDeps: () => CheckoutDeps = checkoutDeps) {
  return async (request: Request, rawSlug: string): Promise<Response> => {
    const slug = gameOfAddress(rawSlug);
    if (!slug) return errorResponse(request, 404, 'not_found', 'There is no such game.');
    const form = await readFormBody(request, 4096);
    if (!form.ok) return form.response;
    const deps = getDeps();
    const lives = readLives(form.value.get('lives'));
    const say = (problem: CheckoutProblem, more: Record<string, string> = {}) =>
      goTo(checkoutSaying(slug, lives, { [PROBLEM_PARAM]: problem, ...more }));
    try {
      return await goOnToPay(deps, request, { slug, form: form.value, lives, say });
    } catch (error) {
      requestLogger(request.headers, deps.logger).error(
        { event: 'checkout.failed', err: error },
        'no payment page was opened',
      );
      return say('unavailable');
    }
  };
}

interface Press {
  slug: string;
  form: URLSearchParams;
  lives: Lives | null;
  /** Back to the summary, which says what is wrong. */
  say: (problem: CheckoutProblem, more?: Record<string, string>) => Response;
}

async function goOnToPay(
  deps: CheckoutDeps,
  request: Request,
  { slug, form, lives, say }: Press,
): Promise<Response> {
  const { headers } = request;
  const { sql, stripe, origin } = deps;
  const now = deps.clock?.() ?? new Date();
  const requestId = acceptRequestId(headers.get(REQUEST_ID_HEADER));
  const log = requestLogger(headers, deps.logger);
  const session = await currentSession(headers, deps.sessions);
  // Signed out in the meantime, or no payments here: the page itself says it.
  if (!session || !stripe) return goTo(checkoutPath(slug));

  if (!lives) return say('lives');
  if (lives === 'eu_uk' && form.get('consent') !== 'on') return say('consent');
  const ip = deps.clientIp(headers);
  const limit = await deps.limiter.check('checkout.create', { ip, account: session.userId }, now);
  if (!limit.allowed) return say('limit', { [WAIT_PARAM]: String(limit.retryAfterSeconds) });

  const texts = agreedTexts();
  const price = form.get('price') ?? '';
  if (!/^\d{1,12}$/.test(price) || form.get('texts') !== versionsOf(texts)) return say('changed');

  // Starting a checkout gives the browser its device ID (Cookie and Device Notice 3.1). Only its
  // hash is ever kept, and Stripe never hears of it.
  const cookies = headers.get('cookie');
  const known = readDeviceCookie(cookies);
  const device = known ?? newDeviceId();
  const leadTo = (path: string): Response =>
    known
      ? goTo(path)
      : withCookie(goTo(path), serializeDeviceCookie(device, DEVICE_COOKIE_SECONDS));

  const queue = await deps.queue();
  const opened = await openOrder(
    { sql, stripe, queue, clock: () => now },
    {
      buyerUserId: session.userId,
      terms: snapshot(slug),
      code: readCodeCookie(cookies),
      seen: { priceCents: BigInt(price), code: form.get('code') || null },
      legal: texts.legal,
      withdrawal: lives === 'eu_uk' ? { consentedAt: now, version: texts.withdrawal } : null,
      from: {
        ip: ip === null ? [] : ipHashCandidates(deps.ipHash(), ip),
        // Nothing tells us the country of an address yet.
        ipCountry: null,
        deviceHash: deviceHash(device),
      },
    },
    requestId,
  );
  log.info({ event: 'checkout.order', outcome: opened.result }, 'went on to pay');

  switch (opened.result) {
    case 'open':
      if (opened.leftOpen) {
        log.warn({ event: 'checkout.page_left_open' }, 'an earlier payment page is still open');
      }
      return leadTo(await openPaymentPage({ sql, stripe, origin, log }, slug, lives, opened.order));
    case 'paid':
      // They paid on the page they had before, a moment ago. The webhook does the same, so should
      // this fail the order is only later.
      await syncPayment(
        { sql, stripe, queue, clock: () => now },
        { checkoutId: opened.checkoutId },
        requestId,
      ).catch((error: unknown) => {
        log.warn({ event: 'checkout.sync_failed', err: error }, 'a paid order waits for its event');
      });
      return leadTo(thankYouPath(slug));
    case 'free':
      return leadTo(thankYouPath(slug));
    case 'changed':
    case 'paused':
      return say(opened.result);
    default:
      // They have it, it is not for sale, or their account is gone: the page says which.
      return goTo(checkoutPath(slug));
  }
}

/** Has Stripe make the page for this try at paying, and says where the buyer goes on. */
async function openPaymentPage(
  {
    sql,
    stripe,
    origin,
    log,
  }: { sql: postgres.Sql; stripe: CheckoutStripe; origin: string; log: Logger },
  slug: string,
  lives: Lives,
  order: OpenOrder,
): Promise<string> {
  const { id: orderId, attempt, startedAt } = order;
  const page = await stripe.createCheckout({
    orderId,
    attempt,
    productName: order.gameTitle,
    priceCents: order.snapshot.priceCents,
    taxBehavior: PRICE_TAX_BEHAVIOR,
    email: order.email,
    expiresAt: checkoutExpiry(startedAt),
    successUrl: `${origin}${thankYouPath(slug)}`,
    cancelUrl: `${origin}${checkoutSaying(slug, lives, { [BACK_PARAM]: '1' })}`,
  });
  if (await keepPaymentPage(sql, { orderId, attempt, checkoutId: page.id })) {
    return toPaymentPath(slug);
  }
  // Another tab has gone on with this order since then, and only one page may take the money.
  await stripe.expireCheckout(page.id).catch((error: unknown) => {
    log.warn({ event: 'checkout.page_left_open', err: error }, 'a second payment page is open');
  });
  return checkoutSaying(slug, lives, { [PROBLEM_PARAM]: 'again' });
}

/**
 * Where somebody goes on who has pressed the button: Stripe's page for the order that waits for
 * their money, or a page of ours when there is none to pay.
 */
export async function paymentPage(
  headers: HeaderSource,
  slug: string,
  { sql, sessions, stripe, logger }: CheckoutDeps = checkoutDeps(),
): Promise<{ stripe: string } | { ours: string }> {
  const summary = { ours: checkoutPath(slug) };
  const session = await currentSession(headers, sessions);
  const order = session && (await checkoutOrder(sql, session.userId, slug));
  if (!stripe || !order?.checkoutId) return summary;
  if (order.status !== 'created') return { ours: thankYouPath(slug) };
  try {
    const page = await stripe.checkout(order.checkoutId);
    if (page.status === 'open' && page.url) return { stripe: page.url };
    if (page.status === 'complete') return { ours: thankYouPath(slug) };
    return { ours: checkoutSaying(slug, null, { [PROBLEM_PARAM]: 'expired' }) };
  } catch (error) {
    requestLogger(headers, logger).error(
      { event: 'checkout.failed', err: error },
      'a payment page was not found again',
    );
    return { ours: checkoutSaying(slug, null, { [PROBLEM_PARAM]: 'unavailable' }) };
  }
}

/**
 * Why a buyer is back from Stripe's page (design 7.2): a card was refused, or their time ran out.
 * `paid` when they have paid after all; null when they only turned back, or nobody can say.
 */
export async function whyBack(
  headers: HeaderSource,
  userId: string,
  slug: string,
  { sql, stripe, logger }: Pick<CheckoutDeps, 'sql' | 'stripe' | 'logger'> = checkoutDeps(),
): Promise<'declined' | 'expired' | 'paid' | null> {
  const order = await checkoutOrder(sql, userId, slug);
  if (order?.status === 'expired') return 'expired';
  if (order?.status === 'failed') return 'declined';
  if (order?.status !== 'created' || !order.checkoutId || !stripe) return null;
  try {
    const page = await stripe.checkout(order.checkoutId);
    if (page.status === 'complete') return 'paid';
    if (page.status === 'expired') return 'expired';
    // Stripe starts a payment when a card is first tried. The page is still open, so it came to
    // nothing.
    return page.paymentIntentId ? 'declined' : null;
  } catch (error) {
    requestLogger(headers, logger).warn(
      { event: 'checkout.failed', err: error },
      'nobody knows why a buyer is back',
    );
    return null;
  }
}
