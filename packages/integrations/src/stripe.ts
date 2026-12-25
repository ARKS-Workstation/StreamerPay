import { CHECKOUT_MINUTES } from '@sp/config';
import {
  isUuid,
  PAYMENT_CURRENCY,
  type BalanceTransactionFacts,
  type ChargeFacts,
  type CheckoutFacts,
  type DisputeEvidence,
  type DisputeFacts,
  type DisputeStage,
  type FraudWarningFacts,
  type NewRefund,
  type PaymentFacts,
  type PaymentRef,
  type RefundFacts,
  type RiskLevel,
} from '@sp/domain';
import Stripe from 'stripe';

/**
 * @sp/integrations/stripe: Stripe (plan 6.1, 6.4, 6.8), and the only place that knows its SDK. That
 * takes a while to load, so this is an entry of its own. Everything else asks through these few
 * functions, and gets facts of our own (`@sp/domain` payments): whole cents as `bigint`, dates, and
 * no field that nothing here reads.
 */

export const STRIPE_API_ORIGIN = 'https://api.stripe.com';

/** The events we handle (plan 6.4). Our webhook endpoint in Stripe is subscribed to these. */
export const STRIPE_EVENTS = [
  'checkout.session.completed',
  'checkout.session.async_payment_succeeded',
  'checkout.session.async_payment_failed',
  'checkout.session.expired',
  'charge.refunded',
  'refund.updated',
  'refund.failed',
  'charge.dispute.created',
  'charge.dispute.funds_withdrawn',
  'charge.dispute.funds_reinstated',
  'charge.dispute.closed',
  'radar.early_fraud_warning.created',
] as const satisfies readonly Stripe.WebhookEndpointCreateParams.EnabledEvent[];
export type StripeEventType = (typeof STRIPE_EVENTS)[number];

/**
 * Stripe's tax code for a video game that is downloaded once and kept (plan 6.1 step 5): "Video
 * Games - downloaded - non subscription - with permanent rights".
 */
export const DOWNLOADED_GAME_TAX_CODE = 'txcd_10201000';

export { CHECKOUT_MINUTES };

/**
 * When a checkout that is made now ends. A minute more than `CHECKOUT_MINUTES`: Stripe counts from
 * when it receives the request, by its own clock, and refuses one that ends a second too soon.
 */
export function checkoutExpiry(now: Date): Date {
  return new Date(now.getTime() + (CHECKOUT_MINUTES + 1) * 60_000);
}

export interface NewCheckout {
  orderId: string;
  /** `orders.checkout_attempt`: asking again for the same attempt gives the same session. */
  attempt: number;
  /** The game's name, as the buyer reads it on Stripe's page. */
  productName: string;
  /** The price after the discount, before any tax that is added to it. */
  priceCents: bigint;
  /** `PRICE_TAX_BEHAVIOR` (O6): whether tax is added to the price or is part of it. */
  taxBehavior: 'exclusive' | 'inclusive';
  /** The buyer's address, which Stripe's page then shows and does not ask for. */
  email: string;
  /**
   * `checkoutExpiry()` of when this attempt began. It has to be the same when the attempt is sent
   * again, as everything else here: Stripe refuses a repeat that says something new.
   */
  expiresAt: Date;
  successUrl: string;
  cancelUrl: string;
}

export interface NewDisputeAnswer {
  /** Stripe's ID of the dispute. */
  disputeId: string;
  stage: DisputeStage;
  evidence: DisputeEvidence;
}

/** An address of ours that Stripe sends events to. */
export interface WebhookEndpointFacts {
  id: string;
  url: string;
  /** False once Stripe gave up on it, or someone switched it off. */
  enabled: boolean;
  events: string[];
}

export interface StripeSettings {
  /** STRIPE_SECRET_KEY. */
  secretKey: string;
  /** STRIPE_API_ORIGIN: the stand-in, in tests and local runs. */
  origin?: string;
  /** For one attempt; a failed one is tried twice more. */
  timeoutMs?: number;
}

export interface StripeClient {
  /** Makes Stripe's payment page for one try at paying for an order (plan 6.1 step 5). */
  createCheckout(checkout: NewCheckout): Promise<CheckoutFacts>;
  /** The session as it is now. */
  checkout(id: string): Promise<CheckoutFacts>;
  /**
   * Closes a payment page, so nobody can pay there any more, and says how the session stands. One
   * that was just paid cannot be closed: it comes back `complete`, and the order is on its way.
   */
  expireCheckout(id: string): Promise<CheckoutFacts>;
  /** Everything Stripe holds about a payment now; null when it did not come from our checkout. */
  payment(ref: PaymentRef): Promise<PaymentFacts | null>;
  /** Refunds all that is left of a payment (P4: full refunds only). */
  refund(refund: NewRefund): Promise<RefundFacts>;
  /**
   * Sends the evidence about a disputed payment to its bank, once for each `stage` (plan 6.7). Null
   * when Stripe has it, or Stripe's word for why it does not take it.
   */
  answerDispute(answer: NewDisputeAnswer): Promise<string | null>;
  /** Lets the buyer keep a disputed payment, for good: the dispute is lost at once. As above. */
  acceptDispute(disputeId: string): Promise<string | null>;
  webhookEndpoints(): Promise<WebhookEndpointFacts[]>;
  /**
   * What moved on our balance from `since` on, or ever, a page at a time. As Stripe lists it: the
   * newest first, so only whoever has read all of it has the oldest.
   */
  balanceTransactions(since: Date | null): AsyncIterable<BalanceTransactionFacts[]>;
}

/**
 * Stripe gave no answer, or refused what was asked. It says which, and never what Stripe wrote
 * about it, which can quote the request: an address, a card.
 */
export class StripeApiError extends Error {
  constructor(
    /** The HTTP status; null when there was no answer. */
    readonly status: number | null,
    /** Stripe's name for the kind of error, such as `invalid_request_error`, or ours. */
    readonly type: string,
    /** Stripe's name for the very error, such as `charge_already_refunded`, when it has one. */
    readonly code: string | null,
    readonly requestId: string | null,
  ) {
    super(
      status === null
        ? `Stripe gave no answer (${type})`
        : `Stripe answered ${status} (${code ?? type}), request ${requestId ?? 'unknown'}`,
    );
    this.name = 'StripeApiError';
  }
}

/** Words of Stripe's own, which are safe to log; anything else that it wrote is not. */
const word = (text: string | undefined): string | null =>
  text !== undefined && /^[A-Za-z0-9_.-]{1,80}$/.test(text) ? text : null;

function stripeError(error: unknown): unknown {
  // Something of ours went wrong while an answer was read.
  if (!(error instanceof Stripe.errors.StripeError)) return error;
  return new StripeApiError(
    error.statusCode ?? null,
    word(error.rawType) ?? word(error.type) ?? 'unknown',
    word(error.code),
    word(error.requestId),
  );
}

/** A whole number of cents. JavaScript counts exactly up to 90 trillion dollars. */
function cents(amount: number): bigint {
  if (!Number.isSafeInteger(amount))
    throw new RangeError('Stripe sent an amount that is not whole');
  return BigInt(amount);
}

function amountForStripe(amount: bigint): number {
  if (amount <= 0n || amount > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError('an amount to charge must be a positive number of cents');
  }
  return Number(amount);
}

const at = (seconds: number): Date => new Date(seconds * 1000);
const seconds = (when: Date): number => Math.floor(when.getTime() / 1000);

const idOf = (object: string | { id: string } | null | undefined): string | null =>
  typeof object === 'string' ? object : (object?.id ?? null);

/**
 * Where a state or province decides the tax: the sales tax of the United States, and the taxes of
 * Canada's provinces. Elsewhere it is part of an address that we have no use for.
 */
const TAXED_BY_STATE = new Set(['US', 'CA']);

function checkoutFacts(session: Stripe.Checkout.Session): CheckoutFacts {
  const address = session.customer_details?.address;
  const said = address?.country?.trim().toUpperCase() ?? '';
  // Nothing about an address may keep a payment from being recorded, so an odd one is left out.
  const country = /^[A-Z]{2}$/.test(said) ? said : null;
  const state = country && TAXED_BY_STATE.has(country) ? address?.state?.trim().slice(0, 64) : null;
  // Not `client_reference_id`: whoever opens a payment link of the account can write that one, and
  // could pay a dollar there for an order of thirty. Only we write the metadata.
  const orderId = session.metadata?.order_id;
  return {
    id: session.id,
    orderId: orderId && isUuid(orderId) ? orderId.toLowerCase() : null,
    status: session.status,
    paymentStatus: session.payment_status,
    currency: session.currency,
    totalCents: session.amount_total === null ? null : cents(session.amount_total),
    taxCents: session.total_details ? cents(session.total_details.amount_tax) : null,
    taxCountry: country,
    taxState: state || null,
    paymentIntentId: idOf(session.payment_intent),
    url: session.url,
    expiresAt: at(session.expires_at),
  };
}

function balanceTransactionFacts(transaction: Stripe.BalanceTransaction): BalanceTransactionFacts {
  return {
    id: transaction.id,
    type: transaction.type,
    reportingCategory: transaction.reporting_category,
    amount: cents(transaction.amount),
    fee: cents(transaction.fee),
    net: cents(transaction.net),
    currency: transaction.currency,
    // The number as JSON had it: `String` writes the shortest text that means the same number.
    exchangeRate: transaction.exchange_rate === null ? null : String(transaction.exchange_rate),
    fees: transaction.fee_details.map((fee) => ({
      type: fee.type,
      description: fee.description,
      amount: cents(fee.amount),
    })),
    sourceId: idOf(transaction.source),
    createdAt: at(transaction.created),
  };
}

const RISK_LEVELS: readonly string[] = [
  'normal',
  'elevated',
  'highest',
  'not_assessed',
  'unknown',
] satisfies RiskLevel[];

function riskLevel(outcome: Stripe.Charge.Outcome | null): RiskLevel | null {
  const level = outcome?.risk_level;
  if (!level) return null;
  // A word Stripe adds one day is something we cannot judge, which is what `unknown` says.
  return RISK_LEVELS.includes(level) ? (level as RiskLevel) : 'unknown';
}

function chargeFacts(charge: Stripe.Charge): ChargeFacts {
  const { balance_transaction: transaction, payment_method_details: method } = charge;
  if (typeof transaction === 'string') throw new Error('Stripe left a balance transaction out');
  return {
    id: charge.id,
    status: charge.status,
    amountCents: cents(charge.amount),
    currency: charge.currency,
    createdAt: at(charge.created),
    riskLevel: riskLevel(charge.outcome),
    cardFingerprint: method?.card?.fingerprint ?? null,
    transaction: transaction && balanceTransactionFacts(transaction),
  };
}

function refundFacts(refund: Stripe.Refund): RefundFacts {
  const ours = refund.metadata?.refund_id;
  return {
    id: refund.id,
    paymentIntentId: idOf(refund.payment_intent),
    chargeId: idOf(refund.charge),
    amountCents: cents(refund.amount),
    currency: refund.currency,
    // Stripe leaves it empty only for refunds older than the field.
    status: refund.status ?? 'succeeded',
    refundId: ours && isUuid(ours) ? ours.toLowerCase() : null,
    failure: refund.failure_reason ?? null,
    createdAt: at(refund.created),
  };
}

function disputeFacts(dispute: Stripe.Dispute): DisputeFacts {
  const chargeId = idOf(dispute.charge);
  if (!chargeId) throw new Error('Stripe sent a dispute without a charge');
  const due = dispute.evidence_details.due_by;
  return {
    id: dispute.id,
    paymentIntentId: idOf(dispute.payment_intent),
    chargeId,
    amountCents: cents(dispute.amount),
    currency: dispute.currency,
    status: dispute.status,
    reason: dispute.reason,
    createdAt: at(dispute.created),
    answerBy: due === null ? null : at(due),
    transactions: dispute.balance_transactions.map(balanceTransactionFacts),
  };
}

const warningFacts = (warning: Stripe.Radar.EarlyFraudWarning): FraudWarningFacts => ({
  id: warning.id,
  actionable: warning.actionable,
  createdAt: at(warning.created),
});

/** How a payment stands that came to nothing, once the buyer is done with Stripe's page. */
const NO_MONEY = new Set(['requires_payment_method', 'canceled']);

/** The most Stripe gives in one page. No payment has as many refunds, disputes or warnings. */
const PAGE = 100;

function wholeList<T>(list: { data: T[]; has_more: boolean }): T[] {
  if (list.has_more) throw new Error('Stripe has more than a page of this for one payment');
  return list.data;
}

export function stripeClient(settings: StripeSettings): StripeClient {
  const origin = new URL(settings.origin ?? STRIPE_API_ORIGIN);
  const secure = origin.protocol === 'https:';
  const stripe = new Stripe(settings.secretKey, {
    host: origin.hostname,
    port: origin.port || (secure ? 443 : 80),
    protocol: secure ? 'https' : 'http',
    timeout: settings.timeoutMs ?? 20_000,
    // Each of our requests can be sent again: a new checkout and a refund carry a key of their own.
    maxNetworkRetries: 2,
    telemetry: false,
  });

  /** Runs one question, and turns Stripe's own errors into ours. */
  const ask = async <T>(question: () => Promise<T>): Promise<T> => {
    try {
      return await question();
    } catch (error) {
      throw stripeError(error);
    }
  };

  /** The same for something that Stripe may refuse for good: then its word for why. */
  const attempt = (act: () => Promise<unknown>): Promise<string | null> =>
    ask(async () => {
      try {
        await act();
        return null;
      } catch (error) {
        if (!(error instanceof Stripe.errors.StripeInvalidRequestError)) throw error;
        return word(error.code) ?? 'refused';
      }
    });

  const checkout = (id: string) =>
    ask(async () => checkoutFacts(await stripe.checkout.sessions.retrieve(id)));

  /** The Checkout Session that a payment came from; null for a payment made another way. */
  const checkoutOf = async (ref: PaymentRef): Promise<string | null> => {
    if ('checkoutId' in ref) return ref.checkoutId;
    const paymentIntentId =
      'paymentIntentId' in ref
        ? ref.paymentIntentId
        : idOf((await stripe.charges.retrieve(ref.chargeId)).payment_intent);
    if (!paymentIntentId) return null;
    const sessions = await stripe.checkout.sessions.list({ payment_intent: paymentIntentId });
    return sessions.data[0]?.id ?? null;
  };

  return {
    checkout,

    createCheckout: (order) =>
      ask(async () => {
        const session = await stripe.checkout.sessions.create(
          {
            mode: 'payment',
            // Cards only (P6); Apple Pay and Google Pay are cards too. Until its version of
            // 2026-09-30 Stripe called this `payment_method_types`, as plan 6.1 does.
            allowed_payment_method_types: ['card'],
            line_items: [
              {
                quantity: 1,
                price_data: {
                  currency: PAYMENT_CURRENCY,
                  unit_amount: amountForStripe(order.priceCents),
                  tax_behavior: order.taxBehavior,
                  product_data: { name: order.productName, tax_code: DOWNLOADED_GAME_TAX_CODE },
                },
              },
            ],
            automatic_tax: { enabled: true },
            // Prices are in US dollars (P6), whatever the account's own setting says.
            adaptive_pricing: { enabled: false },
            customer_email: order.email,
            // To find it by in the dashboard, and the same where only we can write (`checkoutFacts`).
            client_reference_id: order.orderId,
            metadata: { order_id: order.orderId },
            // Refunds and disputes belong to the payment, not to the session.
            payment_intent_data: { metadata: { order_id: order.orderId } },
            expires_at: seconds(order.expiresAt),
            success_url: order.successUrl,
            cancel_url: order.cancelUrl,
          },
          { idempotencyKey: `checkout:${order.orderId}:${order.attempt}` },
        );
        return checkoutFacts(session);
      }),

    expireCheckout: async (id) => {
      try {
        return checkoutFacts(await stripe.checkout.sessions.expire(id));
      } catch (error) {
        if (!(error instanceof Stripe.errors.StripeInvalidRequestError)) throw stripeError(error);
        // Only an open session can be closed. Paid or run out, it needs no closing.
        const now = await checkout(id);
        if (now.status === 'open') throw stripeError(error);
        return now;
      }
    },

    payment: (ref) =>
      ask(async () => {
        const checkoutId = await checkoutOf(ref);
        if (!checkoutId) return null;
        const session = await stripe.checkout.sessions.retrieve(checkoutId, {
          expand: ['payment_intent.latest_charge.balance_transaction'],
        });
        const { payment_intent: intent } = session;
        if (typeof intent === 'string') throw new Error('Stripe left the payment intent out');
        const facts: PaymentFacts = {
          checkout: checkoutFacts(session),
          charge: null,
          failed: session.status === 'complete' && NO_MONEY.has(intent?.status ?? ''),
          refunds: [],
          disputes: [],
          warnings: [],
        };
        const charge = intent?.latest_charge;
        if (typeof charge === 'string') throw new Error('Stripe left the charge out');
        if (!intent || charge?.status !== 'succeeded') return facts;

        const ofPayment = { payment_intent: intent.id, limit: PAGE };
        const [refunds, disputes, warnings] = await Promise.all([
          stripe.refunds.list(ofPayment),
          stripe.disputes.list(ofPayment),
          stripe.radar.earlyFraudWarnings.list(ofPayment),
        ]);
        return {
          ...facts,
          charge: chargeFacts(charge),
          refunds: wholeList(refunds).map(refundFacts),
          disputes: wholeList(disputes).map(disputeFacts),
          warnings: wholeList(warnings).map(warningFacts),
        };
      }),

    refund: (refund) =>
      ask(async () =>
        refundFacts(
          await stripe.refunds.create(
            {
              payment_intent: refund.paymentIntentId,
              ...(refund.reason ? { reason: refund.reason } : {}),
              // The webhook finds our row by this, also when it is faster than this answer.
              metadata: { refund_id: refund.refundId, order_id: refund.orderId },
            },
            // The same key gets the same answer for a day, also when that was a failure at Stripe.
            {
              idempotencyKey: `refund:${refund.refundId}${refund.tries > 0 ? `:${refund.tries}` : ''}`,
            },
          ),
        ),
      ),

    answerDispute: ({ disputeId, stage, evidence }) =>
      attempt(() =>
        stripe.disputes.update(
          disputeId,
          {
            evidence: {
              product_description: evidence.productDescription,
              service_date: evidence.serviceDate,
              access_activity_log: evidence.accessActivityLog,
              refund_policy_disclosure: evidence.refundPolicyDisclosure,
              uncategorized_text: evidence.uncategorizedText,
            },
            // To the bank at once, which mostly takes an answer only one time.
            submit: true,
          },
          { idempotencyKey: `dispute:${disputeId}:${stage}` },
        ),
      ),

    acceptDispute: (disputeId) => attempt(() => stripe.disputes.close(disputeId)),

    webhookEndpoints: () =>
      ask(async () => {
        const endpoints = await stripe.webhookEndpoints.list({ limit: PAGE });
        return endpoints.data.map(({ id, url, status, enabled_events: events }) => ({
          id,
          url,
          enabled: status === 'enabled',
          events,
        }));
      }),

    async *balanceTransactions(since) {
      let after: string | undefined;
      do {
        const page = await ask(() =>
          stripe.balanceTransactions.list({
            limit: PAGE,
            ...(since ? { created: { gte: seconds(since) } } : {}),
            ...(after ? { starting_after: after } : {}),
          }),
        );
        yield page.data.map(balanceTransactionFacts);
        after = page.has_more ? page.data.at(-1)?.id : undefined;
      } while (after);
    },
  };
}

/** A webhook event from Stripe whose signature is right. */
export interface StripeEvent {
  /** `evt_...`: a repeat has the same one. */
  id: string;
  type: string;
  /** The whole event as Stripe sent it. */
  payload: Record<string, unknown>;
}

export type StripeWebhookCheck =
  | { ok: true; event: StripeEvent }
  /** `signature`: not from Stripe, changed on the way, or older than five minutes. */
  | { ok: false; reason: 'signature' | 'not_an_event' };

/** Stripe's own limit on the age of a signature, in seconds: a captured one cannot be sent later. */
export const STRIPE_SIGNATURE_SECONDS = 300;

/**
 * Checks the signature on the bytes as they came, and only then reads them. The SDK's own error
 * goes no further: it holds the whole payload.
 */
export function readStripeWebhook(
  body: Buffer,
  signature: string | undefined,
  secret: string,
  now: Date = new Date(),
): StripeWebhookCheck {
  if (!signature) return { ok: false, reason: 'signature' };
  let payload: unknown;
  try {
    payload = Stripe.webhooks.constructEvent(
      body,
      signature,
      secret,
      STRIPE_SIGNATURE_SECONDS,
      undefined,
      now.getTime(),
    );
  } catch (error) {
    const refused = error instanceof Stripe.errors.StripeSignatureVerificationError;
    return { ok: false, reason: refused ? 'signature' : 'not_an_event' };
  }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return { ok: false, reason: 'not_an_event' };
  }
  const event = payload as Record<string, unknown>;
  const { id, type } = event;
  if (typeof id !== 'string' || !/^evt_[A-Za-z0-9_]{1,200}$/.test(id)) {
    return { ok: false, reason: 'not_an_event' };
  }
  if (typeof type !== 'string' || !/^[a-z0-9_.]{1,100}$/.test(type)) {
    return { ok: false, reason: 'not_an_event' };
  }
  return { ok: true, event: { id, type, payload: event } };
}

/** Whether we act on events of this type; any other is answered and not kept. */
export function isHandledStripeEvent(type: string): type is StripeEventType {
  return (STRIPE_EVENTS as readonly string[]).includes(type);
}

/**
 * Which payment a stored event is about. Only the IDs are read from it: how the payment stands is
 * asked of Stripe, because events come late, twice and in any order (plan 6.4). Null for one that
 * names none.
 */
export function paymentOfEvent(payload: unknown): PaymentRef | null {
  const object = (payload as { data?: { object?: Record<string, unknown> } } | null)?.data?.object;
  if (typeof object !== 'object' || object === null) return null;
  const id = (value: unknown): string | null =>
    typeof value === 'string' && /^[A-Za-z0-9_]{1,255}$/.test(value) ? value : null;
  if (object.object === 'checkout.session') {
    const checkoutId = id(object.id);
    return checkoutId ? { checkoutId } : null;
  }
  const paymentIntentId = id(object.payment_intent);
  if (paymentIntentId) return { paymentIntentId };
  const chargeId = id(object.object === 'charge' ? object.id : object.charge);
  return chargeId ? { chargeId } : null;
}
