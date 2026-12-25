import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { estimatedCardFee } from '@sp/config';
import Stripe from 'stripe';

import { STRIPE_EVENTS, type StripeSettings } from '../stripe';

import {
  balanceTransaction,
  cardCharge,
  checkoutSession,
  customerDetails,
  dispute as disputeObject,
  earlyFraudWarning,
  paymentIntent,
  refund as refundObject,
  webhookEndpoint,
  type Fee,
  type StandInCard,
} from './stripe-objects';

/**
 * Stripe as a small world in memory, for tests and local runs only: it answers over HTTP, so that
 * the real SDK talks to it, with Stripe's own shapes, error answers, idempotency keys, paging and
 * expansion. A test does what people do at Stripe: a buyer pays or gives up, a bank takes the
 * money back, a founder refunds from the dashboard. Each of those moves the money on the account's
 * balance, and makes the events that Stripe would send, signed with our secret.
 *
 * It knows the calls our client makes and a few that later tasks need; anything else is a 404. No
 * real key, card or account is in it.
 */

type Params = { [name: string]: ParamValue };
type ParamValue = string | Params | ParamValue[];

export interface StripeCall {
  /** Such as `POST /v1/refunds`. */
  call: string;
  params: Params;
  idempotencyKey: string | null;
}

/** How a buyer pays. Everything has a simple default: a normal card from the United States. */
export interface Payment {
  card?: Partial<StandInCard>;
  name?: string;
  email?: string;
  country?: string;
  state?: string | null;
  postalCode?: string | null;
  /** The sales tax: added to the price, or found in it, as the session says. */
  taxCents?: number;
  riskLevel?: 'normal' | 'elevated' | 'highest' | 'not_assessed' | 'unknown';
  /** What Stripe takes, in the settlement currency; the plan's estimate (5.4) by default. */
  fees?: Fee[];
  /** The money is not settled yet: `settle()` brings the balance transaction. */
  settleLater?: boolean;
}

export interface NewDispute {
  /** Less than the charge for a partial dispute. */
  amount?: number;
  /** What the bank's dispute costs us. */
  feeCents?: number;
  reason?: string;
  /** Only a question by the bank: no money moves unless it becomes a dispute. */
  inquiry?: boolean;
}

/** An event as it arrives at our webhook. */
export interface SignedEvent {
  body: string;
  /** The `stripe-signature` header. */
  signature: string;
}

/** An answer that refuses, in Stripe's words. */
class Refusal extends Error {
  constructor(
    readonly status: number,
    readonly error: { type: string; code?: string; message: string; param?: string },
  ) {
    super(error.message);
  }
}

const invalid = (message: string, more: { code?: string; param?: string } = {}): Refusal =>
  new Refusal(400, { type: 'invalid_request_error', message, ...more });

const missing = (what: string, id: string): Refusal =>
  new Refusal(404, {
    type: 'invalid_request_error',
    code: 'resource_missing',
    message: `No such ${what}: '${id}'`,
    param: 'id',
  });

const DAY = 86_400;
const HOUR = 3_600;

/** Reads `a[b][0]=c`, which is how the SDK writes nested values. */
export function parseStripeForm(text: string): Params {
  const root: Params = {};
  for (const [path, value] of new URLSearchParams(text)) {
    const keys = path.split(/\[|\]\[|\]/).filter((key) => key !== '');
    const last = keys.pop();
    if (last === undefined) continue;
    let at: Params = root;
    for (const key of keys) at = (at[key] ??= {}) as Params;
    at[last] = value;
  }
  /** Turns `{ '0': a, '1': b }` into a list, at every level. */
  const lists = (value: ParamValue): ParamValue => {
    if (typeof value === 'string' || Array.isArray(value)) return value;
    const entries = Object.entries(value).map(([key, inner]) => [key, lists(inner)] as const);
    return entries.length > 0 && entries.every(([key], index) => key === String(index))
      ? entries.map(([, inner]) => inner)
      : Object.fromEntries(entries);
  };
  return lists(root) as Params;
}

const text = (value: ParamValue | undefined): string | null =>
  typeof value === 'string' ? value : null;
const group = (value: ParamValue | undefined): Params =>
  value !== undefined && typeof value !== 'string' && !Array.isArray(value) ? value : {};
const texts = (value: ParamValue | undefined): Record<string, string> =>
  Object.fromEntries(
    Object.entries(group(value)).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  );
const whole = (value: ParamValue | undefined, param: string): number | null => {
  const written = text(value);
  if (written === null) return null;
  if (!/^-?\d+$/.test(written)) throw invalid(`Invalid integer: ${written}`, { param });
  return Number(written);
};

const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export class StripeStandIn {
  readonly secretKey: string;
  readonly webhookSecret: string;
  readonly sessions = new Map<string, Stripe.Checkout.Session>();
  readonly intents = new Map<string, Stripe.PaymentIntent>();
  readonly charges = new Map<string, Stripe.Charge>();
  readonly refunds = new Map<string, Stripe.Refund>();
  readonly disputes = new Map<string, Stripe.Dispute>();
  readonly warnings = new Map<string, Stripe.Radar.EarlyFraudWarning>();
  readonly transactions = new Map<string, Stripe.BalanceTransaction>();
  readonly endpoints = new Map<string, Stripe.WebhookEndpoint>();
  /** Every event so far, oldest first. */
  readonly events: Stripe.Event[] = [];
  /** Every request to the API, in order. */
  readonly calls: StripeCall[] = [];
  /**
   * The currency the account settles in. With another one than US dollars every movement is
   * converted at `rate`: a dollar cent times the rate is what arrives.
   */
  settlement: { currency: string; rate: number } | null = null;
  /** New refunds wait at the bank: `succeedRefund` or `failRefund` ends them. */
  refundsPend = false;
  /** What Stripe takes for the evidence in a dispute, in some countries; not for an inquiry. */
  counterFeeCents = 0;
  /** What to ask of a price that already holds its tax, by session. */
  private readonly inclusive = new Set<string>();
  private readonly payLinks = new Map<string, Payment>();
  private readonly answers = new Map<string, { request: string; status: number; body: string }>();
  private readonly failures: {
    matches: RegExp;
    status: number | 'lost';
    retry: boolean;
  }[] = [];
  /** Events on their way to an endpoint that asked for them, one after another. */
  private sending: Promise<void> = Promise.resolve();
  private readonly deliverTo = new Set<string>();
  private readonly clock: () => Date;
  private readonly instance = randomBytes(5).toString('hex');
  private made = 0;
  private server: Server | null = null;
  private address = '';

  constructor(options: { clock?: () => Date; secretKey?: string; webhookSecret?: string } = {}) {
    this.clock = options.clock ?? (() => new Date());
    this.secretKey = options.secretKey ?? `sk_test_${randomBytes(12).toString('hex')}`;
    this.webhookSecret = options.webhookSecret ?? `whsec_${randomBytes(24).toString('hex')}`;
  }

  /** Starts answering; a free port unless one is given. */
  async listen(port = 0): Promise<string> {
    const server = createServer((request, response) => {
      this.serve(request, response).catch((error: unknown) => {
        response.writeHead(500).end(String(error));
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', resolve);
    });
    this.server = server;
    this.address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return this.address;
  }

  async close(): Promise<void> {
    const { server } = this;
    if (!server) return;
    this.server = null;
    await this.delivered();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }

  get origin(): string {
    if (!this.address) throw new Error('listen() first');
    return this.address;
  }

  /** Settings for `stripeClient` that reach this stand-in. */
  get settings(): StripeSettings {
    return { secretKey: this.secretKey, origin: this.origin };
  }

  /**
   * Answers the next `times` calls that match with this status, before anything is done. The SDK
   * tries again by itself, twice, unless `retry` is false. A 500 is what a request gets from then on, by
   * its key, as at Stripe for a day; any other status passes with the calls it was asked for.
   */
  fail(
    status: number,
    matches: RegExp = /./,
    options: { times?: number; retry?: boolean } = {},
  ): void {
    for (let i = 0; i < (options.times ?? 1); i += 1) {
      this.failures.push({ matches, status, retry: options.retry ?? true });
    }
  }

  /** Does what the next `times` matching calls ask, and hangs up instead of answering. */
  loseAnswer(matches: RegExp, times = 1): void {
    for (let i = 0; i < times; i += 1) this.failures.push({ matches, status: 'lost', retry: true });
  }

  /** Answers again, however many failures were still to come. */
  recover(): void {
    this.failures.length = 0;
  }

  // What a buyer does on Stripe's page.

  /** The buyer pays. */
  pay(sessionId: string, payment: Payment = {}): Stripe.Charge {
    const session = this.payable(sessionId);
    const { intent, charge } = this.attempt(session, payment);
    this.succeed(charge, payment);
    session.payment_status = 'paid';
    this.complete(session, payment);
    this.emit('charge.succeeded', charge);
    this.emit('payment_intent.succeeded', intent);
    this.emit('checkout.session.completed', session);
    return charge;
  }

  /** The bank refuses the card. The page stays open for another try. */
  decline(sessionId: string, payment: Payment = {}): void {
    const session = this.payable(sessionId);
    const { intent, charge } = this.attempt(session, payment);
    charge.status = 'failed';
    charge.paid = false;
    charge.captured = false;
    charge.amount_captured = 0;
    charge.failure_code = 'card_declined';
    charge.failure_message = 'Your card was declined.';
    this.emit('charge.failed', charge);
    this.emit('payment_intent.payment_failed', intent);
  }

  /**
   * The buyer pays by a method that takes days, should one ever be switched on: the session is
   * complete and not paid until `settlePayment`.
   */
  payLater(sessionId: string, payment: Payment = {}): Stripe.Charge {
    const session = this.payable(sessionId);
    const { intent, charge } = this.attempt(session, payment);
    charge.status = 'pending';
    charge.paid = false;
    intent.status = 'processing';
    this.complete(session, payment);
    this.emit('checkout.session.completed', session);
    return charge;
  }

  /** What became of a `payLater`. */
  settlePayment(sessionId: string, result: 'succeeded' | 'failed', payment: Payment = {}): void {
    const session = this.session(sessionId);
    const charge = this.chargeOf(session);
    const intent = this.intent(String(charge.payment_intent));
    if (result === 'succeeded') {
      charge.status = 'succeeded';
      charge.paid = true;
      this.succeed(charge, payment);
      session.payment_status = 'paid';
      this.emit('checkout.session.async_payment_succeeded', session);
      return;
    }
    charge.status = 'failed';
    intent.status = 'requires_payment_method';
    this.emit('checkout.session.async_payment_failed', session);
  }

  /** The buyer left, and the time ran out. `expires_at` passing does the same by itself. */
  expire(sessionId: string): void {
    const session = this.payable(sessionId);
    session.status = 'expired';
    session.url = null;
    this.emit('checkout.session.expired', session);
  }

  // What happens to the money afterwards.

  /** The balance transaction of a payment that was to be settled later. */
  settle(chargeId: string, payment: Pick<Payment, 'fees'> = {}): void {
    const charge = this.charge(chargeId);
    if (charge.balance_transaction) throw new Error(`${chargeId} is settled already`);
    this.succeed(charge, { ...payment, settleLater: false });
    this.emit('charge.updated', charge);
  }

  /** A refund that nobody asked our platform for, as from Stripe's dashboard. */
  refund(chargeId: string, options: { amount?: number; reason?: string } = {}): Stripe.Refund {
    return this.newRefund(this.charge(chargeId), {
      amount: options.amount ?? null,
      reason: options.reason ?? null,
      metadata: {},
    });
  }

  /** A pending refund reached the buyer. */
  succeedRefund(refundId: string): void {
    const refund = this.refundNamed(refundId);
    if (refund.status !== 'pending') throw new Error(`${refundId} is ${refund.status}`);
    refund.status = 'succeeded';
    this.takeRefund(refund);
    this.emit('refund.updated', refund);
  }

  /** The bank could not give the money to the buyer, so it came back to us. */
  failRefund(refundId: string, reason = 'lost_or_stolen_card'): void {
    const refund = this.refundNamed(refundId);
    if (refund.status !== 'pending' && refund.status !== 'succeeded') {
      throw new Error(`${refundId} is ${refund.status}`);
    }
    refund.status = 'failed';
    refund.failure_reason = reason;
    if (refund.balance_transaction) {
      refund.failure_balance_transaction = this.move({
        type: 'refund_failure',
        reportingCategory: 'refund_failure',
        cents: refund.amount,
        source: refund.id,
        description: 'REFUND FAILURE',
      }).id;
    }
    this.giveBack(refund);
    this.emit('refund.failed', refund);
    this.emit('refund.updated', refund);
  }

  /** A pending refund that is taken back before it was sent. */
  cancelRefund(refundId: string): void {
    const refund = this.refundNamed(refundId);
    if (refund.status !== 'pending') throw new Error(`${refundId} is ${refund.status}`);
    refund.status = 'canceled';
    this.giveBack(refund);
    this.emit('refund.updated', refund);
  }

  /** The bank takes the money back for the cardholder, or first only asks. */
  dispute(chargeId: string, made: NewDispute = {}): Stripe.Dispute {
    const charge = this.charge(chargeId);
    const now = this.now();
    const dispute = disputeObject({
      id: this.id('du'),
      created: now,
      dueBy: now + 7 * DAY,
      amount: made.amount ?? charge.amount,
      charge: charge.id,
      paymentIntent: charge.payment_intent as string | null,
      reason: made.reason ?? 'fraudulent',
      status: made.inquiry ? 'warning_needs_response' : 'needs_response',
    });
    this.disputes.set(dispute.id, dispute);
    charge.disputed = true;
    this.warned(charge, false);
    this.emit('charge.dispute.created', dispute);
    if (!made.inquiry) this.withdraw(dispute.id, made.feeCents);
    return dispute;
  }

  /** The disputed money leaves our balance; for an inquiry that became a real dispute too. */
  withdraw(disputeId: string, feeCents = 1500): void {
    const dispute = this.disputeNamed(disputeId);
    if (dispute.status.startsWith('warning')) dispute.status = 'needs_response';
    dispute.balance_transactions.push(
      this.move({
        type: 'adjustment',
        reportingCategory: 'dispute',
        cents: -dispute.amount,
        fees: [{ type: 'stripe_fee', amount: this.settled(feeCents), description: 'Dispute fee' }],
        source: dispute.id,
        description: `Chargeback withdrawal for ${String(dispute.charge)}`,
      }),
    );
    this.emit('charge.dispute.funds_withdrawn', dispute);
  }

  /** The bank finds for us: the money comes back, and the fee with it if `feeCents` says so. */
  winDispute(disputeId: string, options: { feeCents?: number } = {}): void {
    const dispute = this.disputeNamed(disputeId);
    const inquiry = dispute.status.startsWith('warning');
    dispute.status = inquiry ? 'warning_closed' : 'won';
    dispute.evidence_details.due_by = null;
    this.emit('charge.dispute.closed', dispute);
    if (inquiry) return;
    const fee = options.feeCents ?? 0;
    dispute.balance_transactions.push(
      this.move({
        type: 'adjustment',
        reportingCategory: 'dispute_reversal',
        cents: dispute.amount,
        fees:
          fee > 0
            ? [
                {
                  type: 'stripe_fee',
                  amount: -this.settled(fee),
                  description: 'Dispute fee returned',
                },
              ]
            : [],
        source: dispute.id,
        description: `Chargeback reversal for ${String(dispute.charge)}`,
      }),
    );
    this.emit('charge.dispute.funds_reinstated', dispute);
  }

  /** The bank finds for the cardholder, or we accepted the dispute. */
  loseDispute(disputeId: string): void {
    const dispute = this.disputeNamed(disputeId);
    dispute.status = 'lost';
    dispute.evidence_details.due_by = null;
    this.emit('charge.dispute.closed', dispute);
  }

  /** A card network says that the card was stolen, before anybody disputes the payment. */
  warn(chargeId: string): Stripe.Radar.EarlyFraudWarning {
    const charge = this.charge(chargeId);
    const warning = earlyFraudWarning({
      id: this.id('issfr'),
      created: this.now(),
      charge: charge.id,
      paymentIntent: charge.payment_intent as string | null,
    });
    warning.actionable = !charge.refunded && !charge.disputed;
    this.warnings.set(warning.id, warning);
    this.emit('radar.early_fraud_warning.created', warning);
    return warning;
  }

  /** Stripe sends our balance to the bank: a movement that belongs to no payment. */
  payout(cents: number): Stripe.BalanceTransaction {
    return this.move({
      type: 'payout',
      reportingCategory: 'payout',
      cents: -cents,
      source: this.id('po'),
      description: 'STRIPE PAYOUT',
    });
  }

  /** A fee of the account itself, such as Stripe Tax's own, which belongs to no payment either. */
  accountFee(cents: number, description = 'Automatic Taxes'): Stripe.BalanceTransaction {
    return this.move({
      type: 'stripe_fee',
      reportingCategory: 'fee',
      cents: -cents,
      source: null,
      description,
    });
  }

  // Webhooks.

  /**
   * Registers an address for events. With `deliver`, each event is posted there as it happens, one
   * after another; without it the test sends them itself, in the order it likes.
   */
  addEndpoint(
    url: string,
    options: { events?: readonly string[]; deliver?: boolean } = {},
  ): Stripe.WebhookEndpoint {
    const endpoint = webhookEndpoint({
      id: this.id('we'),
      created: this.now(),
      url,
      events: [...(options.events ?? STRIPE_EVENTS)],
    });
    this.endpoints.set(endpoint.id, endpoint);
    if (options.deliver) this.deliverTo.add(endpoint.id);
    return endpoint;
  }

  /** What Stripe does to an address that failed for days. */
  disableEndpoint(endpointId: string): void {
    const endpoint = this.endpoints.get(endpointId);
    if (!endpoint) throw new Error(`no endpoint ${endpointId}`);
    endpoint.status = 'disabled';
  }

  /** The events of these types so far, oldest first; all of them that we handle by default. */
  eventsOf(...types: string[]): Stripe.Event[] {
    const wanted = types.length > 0 ? types : (STRIPE_EVENTS as readonly string[]);
    return this.events.filter(({ type }) => wanted.includes(type));
  }

  /** The `stripe-signature` header of any body, signed now, or `at` another moment. */
  sign(body: string, at: Date = this.clock()): string {
    return Stripe.webhooks.generateTestHeaderString({
      payload: body,
      secret: this.webhookSecret,
      timestamp: Math.floor(at.getTime() / 1000),
    });
  }

  /** An event the way it arrives at our webhook. */
  signed(event: Stripe.Event, at?: Date): SignedEvent {
    const body = JSON.stringify(event);
    return { body, signature: this.sign(body, at) };
  }

  /** Posts an event to an address once more, as Stripe does until it gets a 200. */
  async send(event: Stripe.Event, url: string): Promise<number> {
    const { body, signature } = this.signed(event);
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'stripe-signature': signature },
      body,
    });
    await response.arrayBuffer();
    return response.status;
  }

  /** Waits until every event so far has reached the endpoints that asked for them. */
  delivered(): Promise<void> {
    return this.sending;
  }

  // Inside.

  private now(): number {
    return Math.floor(this.clock().getTime() / 1000);
  }

  private id(prefix: string): string {
    this.made += 1;
    return `${prefix}_${this.instance}${String(this.made).padStart(8, '0')}`;
  }

  private emit(type: Stripe.Event.Type, object: object): void {
    const event = {
      id: this.id('evt'),
      object: 'event',
      api_version: Stripe.API_VERSION,
      created: this.now(),
      data: { object: structuredClone(object) },
      livemode: false,
      pending_webhooks: this.deliverTo.size,
      request: { id: null, idempotency_key: null },
      type,
    } as unknown as Stripe.Event;
    this.events.push(event);
    for (const id of this.deliverTo) {
      const endpoint = this.endpoints.get(id);
      if (endpoint?.status !== 'enabled' || !endpoint.enabled_events.includes(type)) continue;
      this.sending = this.sending.then(async () => {
        // An address that does not answer is asked twice more; Stripe itself goes on for days.
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const status = await this.send(event, endpoint.url).catch(() => 0);
          if (status >= 200 && status < 300) return;
        }
      });
    }
  }

  private session(id: string): Stripe.Checkout.Session {
    this.closeOverdue();
    const session = this.sessions.get(id);
    if (!session) throw missing('checkout.session', id);
    return session;
  }

  /** Sessions whose time is up close by themselves. */
  private closeOverdue(): void {
    for (const session of this.sessions.values()) {
      if (session.status !== 'open' || session.expires_at > this.now()) continue;
      session.status = 'expired';
      session.url = null;
      this.emit('checkout.session.expired', session);
    }
  }

  private payable(id: string): Stripe.Checkout.Session {
    const session = this.session(id);
    if (session.status !== 'open') throw new Error(`${id} is ${String(session.status)}`);
    return session;
  }

  private named<T>(kept: Map<string, T>, what: string, id: string): T {
    const object = kept.get(id);
    if (!object) throw missing(what, id);
    return object;
  }
  private intent = (id: string) => this.named(this.intents, 'payment_intent', id);
  private charge = (id: string) => this.named(this.charges, 'charge', id);
  private refundNamed = (id: string) => this.named(this.refunds, 'refund', id);
  private disputeNamed = (id: string) => this.named(this.disputes, 'dispute', id);

  /** The charge of a session that was paid or tried. */
  chargeOf(session: Stripe.Checkout.Session | string): Stripe.Charge {
    const { payment_intent: intent } =
      typeof session === 'string' ? this.session(session) : session;
    const charge = intent ? this.intent(String(intent)).latest_charge : null;
    if (!charge) throw new Error('nobody has tried to pay');
    return this.charge(String(charge));
  }

  /** A try at paying: the session's payment intent, made at the first, and a charge of its own. */
  private attempt(
    session: Stripe.Checkout.Session,
    payment: Payment,
  ): { intent: Stripe.PaymentIntent; charge: Stripe.Charge } {
    const price = session.amount_subtotal ?? 0;
    const tax = payment.taxCents ?? 0;
    const total = this.inclusive.has(session.id) ? price : price + tax;
    let intent = session.payment_intent ? this.intent(String(session.payment_intent)) : null;
    if (!intent) {
      intent = paymentIntent({
        id: this.id('pi'),
        created: this.now(),
        amount: total,
        metadata: this.intentMetadata.get(session.id) ?? {},
      });
      this.intents.set(intent.id, intent);
      session.payment_intent = intent.id;
    }
    intent.amount = total;
    const riskLevel = payment.riskLevel ?? 'normal';
    const id = this.id('ch');
    const charge = cardCharge({
      id,
      created: this.now(),
      amount: total,
      paymentIntent: intent.id,
      metadata: { ...intent.metadata },
      buyer: this.buyer(session, payment),
      card: {
        brand: 'visa',
        last4: '4242',
        // Another card each time, unless the test says which.
        fingerprint: `fp${id.slice(3)}`,
        country: payment.country ?? 'US',
        expMonth: 12,
        expYear: 2030,
        ...payment.card,
      },
      riskLevel,
      riskScore: { normal: 12, elevated: 68, highest: 91 }[riskLevel as string] ?? -1,
    });
    this.charges.set(id, charge);
    intent.latest_charge = id;
    session.amount_total = total;
    session.total_details = { amount_discount: 0, amount_shipping: 0, amount_tax: tax };
    return { intent, charge };
  }

  private buyer(session: Stripe.Checkout.Session, payment: Payment) {
    return {
      email: payment.email ?? session.customer_email,
      name: payment.name ?? 'Robin Example',
      country: payment.country ?? 'US',
      state: payment.state === undefined ? (payment.country ? null : 'WA') : payment.state,
      postalCode: payment.postalCode ?? null,
    };
  }

  /** The buyer is done with the page. */
  private complete(session: Stripe.Checkout.Session, payment: Payment): void {
    session.status = 'complete';
    session.url = null;
    session.customer_details = customerDetails(this.buyer(session, payment));
    if (session.automatic_tax.enabled) session.automatic_tax.status = 'complete';
  }

  /** The card was charged, and the money is on its way to our balance. */
  private succeed(charge: Stripe.Charge, payment: Payment): void {
    const intent = this.intent(String(charge.payment_intent));
    intent.status = 'succeeded';
    intent.amount_received = charge.amount;
    if (payment.settleLater) return;
    charge.balance_transaction = this.move({
      type: 'charge',
      reportingCategory: 'charge',
      cents: charge.amount,
      fees: payment.fees ?? [
        {
          type: 'stripe_fee',
          amount: this.settled(Number(estimatedCardFee(BigInt(charge.amount)))),
          description: 'Stripe processing fees',
        },
      ],
      source: charge.id,
      description: null,
    }).id;
  }

  /** Dollar cents in the currency the account settles in. */
  private settled(cents: number): number {
    return this.settlement ? Math.round(cents * this.settlement.rate) : cents;
  }

  /** A movement on the account's balance. */
  private move(made: {
    type: Stripe.BalanceTransaction.Type;
    reportingCategory: string;
    cents: number;
    fees?: Fee[];
    source: string | null;
    description: string | null;
  }): Stripe.BalanceTransaction {
    const now = this.now();
    const transaction = balanceTransaction({
      id: this.id('txn'),
      created: now,
      availableOn: now + 2 * DAY,
      type: made.type,
      reportingCategory: made.reportingCategory,
      amount: this.settled(made.cents),
      fees: made.fees ?? [],
      currency: this.settlement?.currency ?? 'usd',
      // Named only where money was changed, "if applicable" as Stripe says.
      exchangeRate: made.cents === 0 ? null : (this.settlement?.rate ?? null),
      description: made.description,
      source: made.source,
      status: 'pending',
    });
    this.transactions.set(transaction.id, transaction);
    return transaction;
  }

  private newRefund(
    charge: Stripe.Charge,
    asked: { amount: number | null; reason: string | null; metadata: Record<string, string> },
  ): Stripe.Refund {
    if (charge.status !== 'succeeded') throw invalid(`Charge ${charge.id} has not succeeded.`);
    if (charge.disputed && this.chargedBack(charge)) {
      throw invalid(`Charge ${charge.id} has been charged back; cannot issue a refund.`, {
        code: 'charge_disputed',
      });
    }
    const left = charge.amount - charge.amount_refunded;
    if (left <= 0) {
      throw invalid(`Charge ${charge.id} has already been refunded.`, {
        code: 'charge_already_refunded',
      });
    }
    const amount = asked.amount ?? left;
    if (amount <= 0) throw invalid('Invalid positive integer', { param: 'amount' });
    if (amount > left) {
      throw invalid('Refund amount is greater than unrefunded amount on charge', {
        param: 'amount',
      });
    }
    const refund = refundObject({
      id: this.id('re'),
      created: this.now(),
      amount,
      charge: charge.id,
      paymentIntent: charge.payment_intent as string | null,
      reason: asked.reason,
      metadata: asked.metadata,
      status: this.refundsPend ? 'pending' : 'succeeded',
    });
    this.refunds.set(refund.id, refund);
    charge.amount_refunded += amount;
    charge.refunded = charge.amount_refunded === charge.amount;
    if (charge.refunded) this.warned(charge, false);
    if (refund.status === 'succeeded') this.takeRefund(refund);
    this.emit('refund.created', refund);
    this.emit('charge.refunded', charge);
    return refund;
  }

  /** Whether a dispute took the money of this charge, and it has not come back. */
  private chargedBack(charge: Stripe.Charge): boolean {
    return [...this.disputes.values()].some(
      (dispute) =>
        dispute.charge === charge.id &&
        dispute.balance_transactions.reduce((sum, one) => sum + one.amount, 0) < 0,
    );
  }

  private takeRefund(refund: Stripe.Refund): void {
    refund.balance_transaction = this.move({
      type: 'refund',
      reportingCategory: 'refund',
      cents: -refund.amount,
      source: refund.id,
      description: 'REFUND FOR PAYMENT',
    }).id;
  }

  /** A refund that did not happen after all: the charge can be refunded again. */
  private giveBack(refund: Stripe.Refund): void {
    const charge = this.charge(String(refund.charge));
    charge.amount_refunded -= refund.amount;
    charge.refunded = false;
  }

  /** A warning is only worth acting on while the payment stands. */
  private warned(charge: Stripe.Charge, actionable: boolean): void {
    for (const warning of this.warnings.values()) {
      if (warning.charge === charge.id) warning.actionable = actionable;
    }
  }

  // The API.

  private readonly intentMetadata = new Map<string, Record<string, string>>();

  private async serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', this.address);
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString('utf8');
    const method = request.method ?? 'GET';
    if (url.pathname.startsWith('/c/pay/')) {
      this.servePage(method, url.pathname.slice('/c/pay/'.length), body, response);
      return;
    }
    const call = `${method} ${url.pathname}`;
    const params = parseStripeForm(method === 'GET' ? url.search.slice(1) : body);
    const key = [request.headers['idempotency-key']].flat()[0] ?? null;
    this.calls.push({ call, params, idempotencyKey: key });

    const requestId = this.id('req');
    const answer = (
      status: number,
      content: string,
      headers: Record<string, string> = {},
    ): void => {
      response.writeHead(status, {
        'content-type': 'application/json',
        'request-id': requestId,
        'stripe-version': Stripe.API_VERSION,
        ...headers,
      });
      response.end(content);
    };
    const refuse = (refusal: Refusal, headers: Record<string, string> = {}): void =>
      answer(refusal.status, JSON.stringify({ error: refusal.error }), headers);

    if (request.headers.authorization !== `Bearer ${this.secretKey}`) {
      refuse(
        new Refusal(401, { type: 'invalid_request_error', message: 'Invalid API Key provided' }),
      );
      return;
    }
    const failing = this.failures.findIndex(({ matches }) => matches.test(call));
    const failure = failing >= 0 ? this.failures.splice(failing, 1)[0] : undefined;
    if (failure && failure.status !== 'lost') {
      const { status } = failure;
      const refusal = new Refusal(status, {
        type: status === 429 ? 'invalid_request_error' : 'api_error',
        ...(status === 429 ? { code: 'rate_limit' } : {}),
        message: 'as the test asked',
      });
      // It broke while it was at it. Stripe keeps that answer too, as it does any other.
      if (status === 500 && method === 'POST' && key !== null) {
        const body = JSON.stringify({ error: refusal.error });
        this.answers.set(key, { request: JSON.stringify([call, params]), status, body });
      }
      refuse(refusal, failure.retry ? {} : { 'stripe-should-retry': 'false' });
      return;
    }

    const send = (status: number, content: string, headers: Record<string, string> = {}): void => {
      if (failure) response.destroy();
      else answer(status, content, headers);
    };
    // A repeat with the same key gets the first answer again, and nothing is done twice.
    const asked = JSON.stringify([call, params]);
    const before = method === 'POST' && key !== null ? this.answers.get(key) : undefined;
    if (before && before.request !== asked) {
      refuse(
        new Refusal(400, {
          type: 'idempotency_error',
          message:
            'Keys for idempotent requests can only be used with the same parameters they were first used with.',
        }),
      );
      return;
    }
    if (before) {
      send(before.status, before.body, { 'idempotent-replayed': 'true' });
      return;
    }
    try {
      const content = JSON.stringify(this.answer(method, url.pathname, params));
      if (method === 'POST' && key !== null) {
        this.answers.set(key, { request: asked, status: 200, body: content });
      }
      send(200, content);
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      refuse(error);
    }
  }

  private answer(method: string, path: string, params: Params): unknown {
    this.closeOverdue();
    const [, , ...parts] = path.split('/');
    const route = `${method} ${parts.join('/')}`;
    const reply = this.route(route, parts, params);
    const expand = params.expand;
    for (const property of Array.isArray(expand) ? expand : []) {
      const names = String(property).split('.');
      if (names.length > 4) throw invalid('You cannot expand more than 4 levels of a property');
      this.expand(reply, names, String(property));
    }
    return reply;
  }

  private route(route: string, parts: string[], params: Params): unknown {
    const id = parts[1] ?? '';
    switch (route.replace(/\/(cs|pi|ch|re|du|issfr|txn|we)_[A-Za-z0-9_]+/, '/:id')) {
      case 'POST checkout/sessions':
        return structuredClone(this.createSession(params));
      case 'GET checkout/sessions':
        return this.list(
          this.sessions,
          params,
          ['payment_intent', 'status'],
          '/v1/checkout/sessions',
        );
      case 'GET checkout/sessions/:id':
        return structuredClone(this.session(parts[2] ?? ''));
      case 'POST checkout/sessions/:id/expire': {
        const session = this.session(parts[2] ?? '');
        if (session.status !== 'open') {
          throw invalid(
            `Only Checkout Sessions with a status in ["open"] can be expired. This Checkout Session has a status of \`${String(session.status)}\`.`,
          );
        }
        this.expire(session.id);
        return structuredClone(session);
      }
      case 'GET payment_intents/:id':
        return structuredClone(this.intent(id));
      case 'GET charges/:id':
        return structuredClone(this.charge(id));
      case 'POST refunds':
        return structuredClone(this.createRefund(params));
      case 'GET refunds':
        return this.list(this.refunds, params, ['payment_intent', 'charge'], '/v1/refunds');
      case 'GET refunds/:id':
        return structuredClone(this.refundNamed(id));
      case 'GET disputes':
        return this.list(this.disputes, params, ['payment_intent', 'charge'], '/v1/disputes');
      case 'GET disputes/:id':
        return structuredClone(this.disputeNamed(id));
      case 'POST disputes/:id':
        return structuredClone(this.updateDispute(this.disputeNamed(id), params));
      case 'POST disputes/:id/close':
        if (this.disputeNamed(id).status !== 'needs_response') {
          throw invalid('This dispute is already closed');
        }
        this.loseDispute(id);
        return structuredClone(this.disputeNamed(id));
      case 'GET radar/early_fraud_warnings':
        return this.list(
          this.warnings,
          params,
          ['payment_intent', 'charge'],
          '/v1/radar/early_fraud_warnings',
        );
      case 'GET balance_transactions':
        return this.list(
          this.transactions,
          params,
          ['source', 'type', 'currency', 'payout'],
          '/v1/balance_transactions',
        );
      case 'GET balance_transactions/:id':
        return structuredClone(this.named(this.transactions, 'balance_transaction', id));
      case 'GET webhook_endpoints':
        return this.list(this.endpoints, params, [], '/v1/webhook_endpoints');
      default:
        throw new Refusal(404, {
          type: 'invalid_request_error',
          message: `Unrecognized request URL (${route}).`,
        });
    }
  }

  /** Refuses a parameter Stripe does not have, as Stripe does. */
  private only(params: Params, names: readonly string[]): void {
    const unknown = Object.keys(params).find((name) => name !== 'expand' && !names.includes(name));
    if (!unknown) return;
    throw invalid(`Received unknown parameter: ${unknown}`, {
      code: 'parameter_unknown',
      param: unknown,
    });
  }

  private createSession(params: Params): Stripe.Checkout.Session {
    this.only(params, [
      'adaptive_pricing',
      'allowed_payment_method_types',
      'automatic_tax',
      'billing_address_collection',
      'branding_settings',
      'cancel_url',
      'client_reference_id',
      'consent_collection',
      'custom_text',
      'customer_creation',
      'customer_email',
      'expires_at',
      'line_items',
      'locale',
      'metadata',
      'mode',
      'payment_intent_data',
      'payment_method_options',
      'submit_type',
      'success_url',
      'ui_mode',
      'wallet_options',
    ]);
    if (text(params.mode) !== 'payment') throw invalid('This stand-in knows mode=payment only');
    const items = Array.isArray(params.line_items) ? params.line_items.map(group) : [];
    if (items.length === 0)
      throw invalid('Missing required param: line_items.', { param: 'line_items' });
    let price = 0;
    let inclusive = false;
    for (const item of items) {
      const data = group(item.price_data);
      const unit = whole(data.unit_amount, 'line_items[0][price_data][unit_amount]');
      const quantity = whole(item.quantity, 'line_items[0][quantity]');
      if (unit === null || quantity === null) throw invalid('Missing required param: unit_amount.');
      if (text(data.currency) !== 'usd') throw invalid('This stand-in knows usd only');
      if (!text(group(data.product_data).name)) {
        throw invalid('Missing required param: line_items[0][price_data][product_data][name].');
      }
      inclusive ||= text(data.tax_behavior) === 'inclusive';
      price += unit * quantity;
    }
    if (price < 50) {
      throw invalid("The Checkout Session's total amount must convert to at least 50 cents.", {
        code: 'amount_too_small',
      });
    }
    const successUrl = text(params.success_url);
    if (!successUrl || !URL.canParse(successUrl)) {
      throw invalid('Not a valid URL', { code: 'url_invalid', param: 'success_url' });
    }
    const cancelUrl = text(params.cancel_url);
    if (cancelUrl !== null && !URL.canParse(cancelUrl)) {
      throw invalid('Not a valid URL', { code: 'url_invalid', param: 'cancel_url' });
    }
    const email = text(params.customer_email);
    if (email !== null && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      throw invalid(`Invalid email address: ${email}`, {
        code: 'email_invalid',
        param: 'customer_email',
      });
    }
    const now = this.now();
    const expiresAt = whole(params.expires_at, 'expires_at') ?? now + DAY;
    if (expiresAt < now + HOUR / 2 || expiresAt > now + DAY) {
      throw invalid(
        'The `expires_at` timestamp must be between 30 minutes and 24 hours from Checkout Session creation.',
        { param: 'expires_at' },
      );
    }
    const id = this.id('cs_test');
    const session = checkoutSession({
      id,
      created: now,
      expiresAt,
      priceCents: price,
      automaticTax: text(group(params.automatic_tax).enabled) === 'true',
      clientReferenceId: text(params.client_reference_id),
      customerEmail: email,
      successUrl,
      cancelUrl,
      metadata: texts(params.metadata),
      paymentMethods: Array.isArray(params.allowed_payment_method_types)
        ? params.allowed_payment_method_types.map(String)
        : null,
      url: `${this.address}/c/pay/${id}`,
    });
    this.sessions.set(id, session);
    if (inclusive) this.inclusive.add(id);
    this.intentMetadata.set(id, texts(group(params.payment_intent_data).metadata));
    return session;
  }

  private createRefund(params: Params): Stripe.Refund {
    this.only(params, ['amount', 'charge', 'metadata', 'payment_intent', 'reason']);
    const intentId = text(params.payment_intent);
    const chargeId =
      text(params.charge) ?? String(intentId ? this.intent(intentId).latest_charge : '');
    if (!chargeId)
      throw invalid('One of the following params should be provided: payment_intent or charge.');
    const reason = text(params.reason);
    if (reason !== null && !['duplicate', 'fraudulent', 'requested_by_customer'].includes(reason)) {
      throw invalid('Invalid reason', { param: 'reason' });
    }
    return this.newRefund(this.charge(chargeId), {
      amount: whole(params.amount, 'amount'),
      reason,
      metadata: texts(params.metadata),
    });
  }

  /** Evidence for the bank; `submit` sends it, and the bank then decides. */
  private updateDispute(dispute: Stripe.Dispute, params: Params): Stripe.Dispute {
    this.only(params, ['evidence', 'metadata', 'submit']);
    if (!['needs_response', 'warning_needs_response'].includes(dispute.status)) {
      throw invalid('This dispute is already closed');
    }
    const evidence = texts(params.evidence);
    for (const [field, said] of Object.entries(evidence)) {
      if (!Object.hasOwn(dispute.evidence, field)) {
        throw invalid(`Received unknown parameter: evidence[${field}]`);
      }
      if (said.length > 20_000) throw invalid(`evidence[${field}] is too long`);
    }
    Object.assign(dispute.evidence, evidence);
    dispute.evidence_details.has_evidence ||= Object.keys(evidence).length > 0;
    Object.assign(dispute.metadata, texts(params.metadata));
    if (text(params.submit) !== 'false') {
      dispute.status =
        dispute.status === 'needs_response' ? 'under_review' : 'warning_under_review';
      dispute.evidence_details.submission_count += 1;
      if (this.counterFeeCents > 0 && dispute.status === 'under_review') {
        const description = 'Dispute countered fee';
        const amount = this.settled(this.counterFeeCents);
        dispute.balance_transactions.push(
          this.move({
            ...{ type: 'adjustment', reportingCategory: 'dispute', cents: 0 },
            ...{
              fees: [{ type: 'stripe_fee', amount, description }],
              source: dispute.id,
              description,
            },
          }),
        );
      }
      this.emit('charge.dispute.updated', dispute);
    }
    return dispute;
  }

  /** A page of a list, newest first, by the cursors and filters the call gives. */
  private list(
    kept: Map<string, { id: string; created: number }>,
    params: Params,
    filters: readonly string[],
    url: string,
  ): { object: 'list'; data: unknown[]; has_more: boolean; url: string } {
    this.only(params, ['created', 'ending_before', 'limit', 'starting_after', ...filters]);
    const limit = whole(params.limit, 'limit') ?? 10;
    if (limit < 1 || limit > 100) throw invalid('Invalid integer: limit', { param: 'limit' });
    const between = group(params.created);
    const bound = (name: string, none: number): number =>
      whole(between[name], `created[${name}]`) ?? none;
    const [gt, gte] = [bound('gt', -Infinity), bound('gte', -Infinity)];
    const [lt, lte] = [bound('lt', Infinity), bound('lte', Infinity)];
    const all = [...kept.values()].reverse().filter((object) => {
      const { created } = object;
      if (created <= gt || created < gte || created >= lt || created > lte) return false;
      return filters.every((name) => {
        const wanted = text(params[name]);
        return wanted === null || (object as unknown as Record<string, unknown>)[name] === wanted;
      });
    });
    const place = (cursor: string): number => {
      const index = all.findIndex(({ id }) => id === cursor);
      if (index < 0) throw missing('object', cursor);
      return index;
    };
    const after = text(params.starting_after);
    const before = text(params.ending_before);
    const page = (start: number, end: number, more: boolean) => ({
      object: 'list' as const,
      data: structuredClone(all.slice(start, end)),
      has_more: more,
      url,
    });
    if (before !== null) {
      // The page that ends right before the cursor: the objects that are just newer than it.
      const end = place(before);
      return page(Math.max(0, end - limit), end, end > limit);
    }
    const start = after === null ? 0 : place(after) + 1;
    return page(start, start + limit, start + limit < all.length);
  }

  /** Puts whole objects where their IDs stand, along `payment_intent.latest_charge` and the like. */
  private expand(object: unknown, names: string[], whole: string): void {
    const [name, ...rest] = names;
    if (name === undefined || object === null) return;
    if (Array.isArray(object)) {
      for (const one of object) this.expand(one, names, whole);
      return;
    }
    const holder = object as Record<string, unknown>;
    if (name === 'refunds' && holder.object === 'charge') {
      holder.refunds = this.list(
        this.refunds,
        { charge: String(holder.id) },
        ['charge'],
        '/v1/refunds',
      );
    }
    if (!(name in holder)) {
      throw invalid(`This property cannot be expanded (${whole}).`, { param: 'expand[]' });
    }
    const value = holder[name];
    if (typeof value === 'string') {
      const found =
        this.intents.get(value) ??
        this.charges.get(value) ??
        this.transactions.get(value) ??
        this.refunds.get(value) ??
        this.disputes.get(value);
      if (!found) throw invalid(`This property cannot be expanded (${whole}).`);
      holder[name] = structuredClone(found);
    }
    this.expand(holder[name], rest, whole);
  }

  // Stripe's own page, where the buyer pays (a browser test, or a developer).

  /** What a payment on the page of this session is like, for what a form would not ask. */
  payAs(sessionId: string, payment: Payment): void {
    this.payLinks.set(sessionId, payment);
  }

  private servePage(method: string, id: string, body: string, response: ServerResponse): void {
    const show = (status: number, title: string, content: string): void => {
      response.writeHead(status, { 'content-type': 'text/html; charset=utf-8' });
      response.end(
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head>` +
          `<body><main><h1>${title}</h1>${content}</main></body></html>`,
      );
    };
    const go = (to: string): void => {
      response.writeHead(303, { location: to });
      response.end();
    };
    this.closeOverdue();
    const session = this.sessions.get(id);
    if (session?.status !== 'open') {
      show(404, 'Something went wrong', '<p>This payment page is closed.</p>');
      return;
    }
    const form = new URLSearchParams(body);
    if (method === 'POST' && form.get('action') === 'pay') {
      const country = form.get('country')?.trim().toUpperCase();
      const state = form.get('state')?.trim();
      this.pay(id, {
        ...(form.get('name') ? { name: String(form.get('name')) } : {}),
        ...(country ? { country, state: state || null } : {}),
        ...this.payLinks.get(id),
      });
      go(String(session.success_url).replaceAll('{CHECKOUT_SESSION_ID}', id));
      return;
    }
    if (method === 'POST' && form.get('action') === 'leave' && session.cancel_url) {
      go(session.cancel_url);
      return;
    }
    const declined = method === 'POST' && form.get('action') === 'decline';
    if (declined) this.decline(id, this.payLinks.get(id));
    const button = (action: string, words: string) =>
      `<button name="action" value="${action}">${words}</button>`;
    show(
      200,
      'Pay',
      `<p>$${((session.amount_subtotal ?? 0) / 100).toFixed(2)}</p>` +
        `<p>${escapeHtml(session.customer_email ?? '')}</p>` +
        (declined ? '<p role="alert">Your card was declined.</p>' : '') +
        '<form method="post"><label>Name <input name="name"></label>' +
        '<label>Country <input name="country" value="US"></label>' +
        '<label>State <input name="state" value="WA"></label>' +
        button('pay', 'Pay') +
        button('decline', 'Pay with a card that is declined') +
        (session.cancel_url ? button('leave', 'Back') : '') +
        '</form>',
    );
  }
}
