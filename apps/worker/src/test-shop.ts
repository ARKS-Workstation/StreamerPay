import {
  createAlerter,
  MESSAGE_SEND_JOB,
  migrate,
  recipientState,
  storeStripeEvent,
  type Alerter,
  type FollowedPayment,
  type Incident,
} from '@sp/db';
import { seedOrder, type OrderToSeed, type SeededOrder } from '@sp/db/fixtures';
import { createLogger, generateKeyEntry, parseKeyring } from '@sp/domain';
import { createMailer, memoryTransport } from '@sp/integrations';
import { StripeStandIn } from '@sp/integrations/fixtures';
import { checkoutExpiry, stripeClient } from '@sp/integrations/stripe';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase, type TestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll } from 'vitest';

import { sendQueuedMessage, type SendDeps, type SendOutcome } from './messages';
import { handleStripeEvent, type CardFeeLook, type PaymentJobDeps } from './payments';
import { messageTemplates } from './templates';
import { withdrawalText } from './withdrawal-text';

/**
 * The store as the payment tests see it: a database of their own, Stripe's stand-in, and the jobs
 * between the two, which run as the application's own role. For tests only.
 */

/** One of Stripe's events, as `StripeStandIn` keeps them. */
export type StandInEvent = StripeStandIn['events'][number];

export interface ShopOrder extends SeededOrder {
  /** The buyer's address. */
  email: string;
}

export type LedgerRow = [group: string, line: string, whose: string, cents: number];

const company = {
  legalName: 'StreamerPay Games AB',
  postalAddress: 'Storgatan 1, 111 22 Stockholm, Sweden',
};

export class Shop {
  readonly standIn: StripeStandIn;
  /** The emails that went out. */
  readonly outbox = memoryTransport();
  /** What the founders were told of, once for each incident. */
  readonly alerts: Incident[] = [];
  /** The moment it is, for Stripe and for the jobs. */
  now = new Date();
  /** Everything the jobs logged, one line of JSON each. */
  readonly logged: string[] = [];
  /** Jobs that were queued along with a change, such as the sending of a receipt. */
  readonly queued: { name: string; payload: unknown }[] = [];
  /** Later looks at a payment that had no card fee yet, and when each is due. */
  readonly looks: { look: CardFeeLook; at: Date }[] = [];
  /** The application's own connection. */
  app!: postgres.Sql;
  private heard = 0;
  private posted = 0;
  private readonly sealing = parseKeyring(
    generateKeyEntry(1),
    { min: 32, max: 32 },
    'SEALING_KEYS',
  );

  constructor(readonly db: TestDatabase) {
    this.standIn = new StripeStandIn({ clock: () => this.now });
  }

  /** As the owner of the tables, for what only a test does. */
  get sql(): postgres.Sql {
    return this.db.sql;
  }

  get deps(): PaymentJobDeps {
    return {
      sql: this.app,
      stripe: stripeClient(this.standIn.settings),
      queue: {
        send: async (name, { payload }) => {
          this.queued.push({ name, payload });
          return 'job';
        },
      },
      clock: () => this.now,
      alerter: this.alerter,
      lookAgain: async (look, _requestId, seconds) => {
        this.looks.push({ look, at: new Date(this.now.getTime() + seconds * 1000) });
      },
    };
  }

  /** What a job is given besides its payload. */
  readonly context = {
    requestId: 'request-of-a-test',
    log: createLogger({ level: 'info' }, { write: (line: string) => void this.logged.push(line) }),
  };

  later(days: number, hours = 0): void {
    this.now = new Date(this.now.getTime() + (days * 24 + hours) * 3_600_000);
  }

  /** An order as the checkout leaves it: open, with Stripe's payment page for it. */
  async order(wanted: Omit<OrderToSeed, 'status'> = {}): Promise<ShopOrder> {
    const order = await seedOrder(this.sql, { at: this.now, ...wanted, status: 'created' });
    const [buyer] = await this.sql<{ email: string }[]>`
      SELECT email FROM users WHERE id = ${order.buyerUserId}
    `;
    const email = buyer?.email ?? '';
    return { ...order, email, checkoutId: await this.page({ ...order, email }, 1) };
  }

  /** Makes a payment page for an order, which is then the order's own. */
  async page(order: Omit<ShopOrder, 'checkoutId'>, attempt: number): Promise<string> {
    const { id } = await stripeClient(this.standIn.settings).createCheckout({
      orderId: order.orderId,
      attempt,
      productName: order.snapshot.game,
      priceCents: order.snapshot.priceCents,
      taxBehavior: 'exclusive',
      email: order.email,
      expiresAt: checkoutExpiry(this.now),
      successUrl: 'https://store.example/thanks',
      cancelUrl: 'https://store.example/games/horror',
    });
    await this.app`
      UPDATE orders SET stripe_checkout_session_id = ${id}, checkout_attempt = ${attempt}
      WHERE id = ${order.orderId}
    `;
    return id;
  }

  /** The events that happened since this was last asked, of the types we subscribe to. */
  news(): StandInEvent[] {
    const events = this.standIn.eventsOf();
    const news = events.slice(this.heard);
    this.heard = events.length;
    return news;
  }

  /** Stores an event as the api does, and runs its job. */
  async hear(event: StandInEvent): Promise<FollowedPayment | null> {
    await storeStripeEvent(this.app, {
      eventId: event.id,
      type: event.type,
      payload: event,
      now: this.now,
    });
    return handleStripeEvent(this.deps, event.id, this.context);
  }

  /** Hears every event since the last time, one after another, and says what each did. */
  async hearAll(): Promise<(FollowedPayment | null)[]> {
    const outcomes: (FollowedPayment | null)[] = [];
    for (const event of this.news()) outcomes.push(await this.hear(event));
    return outcomes;
  }

  get alerter(): Alerter {
    const tell = async (incident: Incident) => void this.alerts.push(incident);
    return createAlerter(this.app, tell, { clock: () => this.now });
  }

  /** What the job that sends the queued emails has. */
  get mail(): SendDeps {
    return {
      sql: this.app,
      mailer: createMailer({
        transport: this.outbox,
        senders: {
          transactional: 'StreamerPay <hello@mail.streamerpay.example>',
          lead: 'StreamerPay <hello@news.streamerpay.example>',
        },
        company,
        recipient: (email) => recipientState(this.app, email),
      }),
      templates: messageTemplates({
        assetsOrigin: 'https://assets.streamerpay.example',
        withdrawal: withdrawalText({ ...company, contactEmail: 'hello@streamerpay.example' }),
      }),
      company,
      origin: 'https://streamerpay.example',
      ourHosts: ['streamerpay.example'],
      sealing: this.sealing,
      alerter: this.alerter,
      clock: () => this.now,
    };
  }

  /** Runs the send job of every email that was queued since the last time. */
  async post(): Promise<SendOutcome[]> {
    const jobs = this.queued.slice(this.posted);
    this.posted = this.queued.length;
    const outcomes: SendOutcome[] = [];
    for (const { name, payload } of jobs) {
      if (name !== MESSAGE_SEND_JOB) continue;
      const { messageId } = payload as { messageId: string };
      outcomes.push(await sendQueuedMessage(this.mail, messageId));
    }
    return outcomes;
  }

  /** The order's row, with money as text. */
  async row(orderId: string): Promise<postgres.Row> {
    const [row] = await this.sql`SELECT * FROM orders WHERE id = ${orderId}`;
    if (!row) throw new Error(`no order ${orderId}`);
    return row;
  }

  /** The licences that came with an order: at most one, or something is wrong. */
  licences(orderId: string) {
    return this.sql<{ user_id: string; game_id: string; kind: string; status: string }[]>`
      SELECT user_id, game_id, kind, status FROM entitlements WHERE order_id = ${orderId}
    `;
  }

  /** The emails about an order, as they were queued. */
  mails(orderId: string) {
    return this.sql<{ template_id: string; recipient: string; idempotency_key: string }[]>`
      SELECT template_id, recipient, idempotency_key FROM messages WHERE order_id = ${orderId}
      ORDER BY created_at, id
    `;
  }

  /** What the ledger says of an order, oldest line first: the group, the line, whose, the cents. */
  async ledger(orderId: string): Promise<LedgerRow[]> {
    const rows = await this.sql<{ kind: string; line: string; whose: string; cents: string }[]>`
      SELECT g.kind, e.line, coalesce(e.account_id::text, e.account_type) AS whose,
        e.amount_cents AS cents
      FROM ledger_entries e JOIN ledger_entry_groups g ON g.id = e.entry_group_id
      WHERE e.order_id = ${orderId} ORDER BY e.created_at, g.id, e.position
    `;
    return rows.map(({ kind, line, whose, cents }) => [kind, line, whose, Number(cents)]);
  }

  /** The refunds of an order, the first one decided first, with money as text. */
  refunds(orderId: string) {
    return this.sql<
      {
        id: string;
        path: string;
        reason: string | null;
        status: string;
        amount: string;
        tax: string;
        stripe_refund_id: string | null;
        second_payment_id: string | null;
      }[]
    >`
      SELECT id, path, reason, status, amount_cents AS amount, tax_cents AS tax, stripe_refund_id,
        second_payment_id
      FROM refunds WHERE order_id = ${orderId} ORDER BY created_at, id
    `;
  }

  /** Resolves once a job waits for something that a transaction of the test holds. */
  async someoneWaits(): Promise<void> {
    const waiting = () => this.sql`
      SELECT 1 FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'
    `;
    while ((await waiting()).length === 0) await new Promise((next) => setTimeout(next, 5));
  }

  /** What waits for the founders. */
  queueItems() {
    return this.sql<
      { kind: string; subject: string; status: string; evidence: Record<string, unknown> }[]
    >`SELECT kind, subject, status, evidence FROM founder_queue_items ORDER BY created_at, id`;
  }
}

/** The calling file's shop, open before its first test. */
export function useShop(): Shop {
  const shop = new Shop(useTestDatabase());
  beforeAll(async () => {
    await migrate(shop.db.url);
    await shop.standIn.listen();
    shop.app = postgres(shop.db.url, {
      prepare: false,
      max: 6,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await shop.standIn.close();
    await shop.app.end({ timeout: 5 });
  });
  return shop;
}
