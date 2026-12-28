import {
  createAlerter,
  createRateLimiter,
  createSessionStore,
  migrate,
  recipientState,
  type Alerter,
} from '@sp/db';
import {
  createLogger,
  generateKeyEntry,
  parseKeyring,
  rateLimitHash,
  type Logger,
} from '@sp/domain';
import { createMailer } from '@sp/integrations';
import { StripeStandIn } from '@sp/integrations/fixtures';
import { isHandledStripeEvent, stripeClient } from '@sp/integrations/stripe';
import postgres from 'postgres';

import { buildServer, type ApiServer } from '../../../apps/api/src/server';
import { stripeWebhook } from '../../../apps/api/src/stripe-webhook';
import type { CheckoutDeps } from '../../../apps/web/lib/checkout';
import { webLogger } from '../../../apps/web/lib/log';
import { clearingJob } from '../../../apps/worker/src/clearing';
import {
  disputeAnswersJob,
  openDisputesJob,
  type DisputeJobDeps,
} from '../../../apps/worker/src/dispute-answers';
import { queueRulesJob } from '../../../apps/worker/src/founder-queue';
import { messageSendJob } from '../../../apps/worker/src/messages';
import { moneyNoticesJob } from '../../../apps/worker/src/money-notices';
import {
  cardFeeJob,
  paymentSweepJob,
  stripeEventJob,
  type PaymentJobDeps,
} from '../../../apps/worker/src/payments';
import { disputeRatesJob, fraudFlagsJob } from '../../../apps/worker/src/fraud-rules';
import { moneyCheckJobs } from '../../../apps/worker/src/money-checks';
import { followReferralsJob, identityChecksJob } from '../../../apps/worker/src/referrals';
import { refundRequestsJob } from '../../../apps/worker/src/refund-requests';
import { stripeBalanceJob, type StripeBalanceDeps } from '../../../apps/worker/src/stripe-balance';
import { messageTemplates } from '../../../apps/worker/src/templates';
import { withdrawalText } from '../../../apps/worker/src/withdrawal-text';
import type { Chance } from './chance';
import { Jobs } from './jobs';
import { STRIPE } from './rates';
import { HOUR, MINUTE, SECOND, Timeline } from './timeline';

export const ORIGIN = 'https://streamerpay.example';
/** The header in which our proxy names the buyer's address. */
export const ADDRESS_HEADER = 'x-simulated-address';

const COMPANY = {
  legalName: 'StreamerPay Games AB',
  postalAddress: 'Storgatan 1, 111 22 Stockholm, Sweden',
};

/** How long after somebody did something the jobs that look for news may still find some. */
const NEWS_FOR = 50 * MINUTE;

type StandInEvent = StripeStandIn['events'][number];

/** The payment that a message about a payment page is about. */
const paymentOf = ({ data }: StandInEvent): unknown =>
  (data.object as { payment_intent?: unknown }).payment_intent;

/** Puts the games on sale, each with a build that its buyers can download. */
async function openStore(sql: postgres.Sql): Promise<void> {
  await sql`UPDATE games SET status = 'on_sale'`;
  await sql`
    INSERT INTO releases (game_id, platform, channel, version, manifest_seq, required, min_supported,
      size_bytes, sha256, object_key, manifest, signature, key_id)
    SELECT id, 'windows', 'stable', '1.0.0', 1, false, '1.0.0', 1000, ${'ab'.repeat(32)},
      'builds/' || slug || '.zip', '{"expires_at":"2099-01-01T00:00:00Z"}', 's', 'simulated'
    FROM games
  `;
  await sql`UPDATE releases SET hash_verified_at = now()`;
  await sql`UPDATE releases SET published_at = now()`;
}

/** How Stripe's messages reached us. */
export interface Deliveries {
  events: number;
  late: number;
  twice: number;
  lost: number;
}

export interface WorldOptions {
  /** An empty database, as its owner. */
  databaseUrl: string;
  start: Date;
  chance: Chance;
  /** From which level on the services' own log lines are written; none unless said. */
  logLevel?: string;
}

/** The connections of the three services, and one as the owner of the tables. */
interface Connections {
  /** To make people, and to look at the books in the end. */
  owner: postgres.Sql;
  /** Of the web app and the api: the application's role, through a pool. */
  web: postgres.Sql;
  /** Of the worker: the same role, directly. */
  worker: postgres.Sql;
}

/**
 * StreamerPay with everything real in it but the people, the clock and Stripe: a database of its own
 * with our migrations, the checkout's own route, the api's own webhook and the worker's own jobs, each
 * as the application's role. Stripe is the stand-in that answers over HTTP to the real SDK. So nothing
 * here writes a line into the ledger or changes an order: only what happens at Stripe does.
 */
export class World {
  readonly jobs: Jobs;
  readonly log: Logger;
  /** What the founders were told of at once. */
  readonly alerts: string[] = [];
  readonly deliveries: Deliveries = { events: 0, late: 0, twice: 0, lost: 0 };
  /** How many people have an account, streamers not counted. */
  buyers = 0;
  readonly keys = {
    ipHash: parseKeyring(generateKeyEntry(1), { min: 32, max: 64 }, 'IP_HASH_KEYS'),
    sealing: parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS'),
    accounts: parseKeyring(generateKeyEntry(1), { min: 32, max: 64 }, 'ACCOUNT_HASH_KEYS'),
  };
  /** What the checkout has on the web server (`checkoutDeps`), with the clock and Stripe of here. */
  readonly checkout: CheckoutDeps;
  /** What the worker's jobs about payments have (`stripeJobs`). */
  readonly payments: PaymentJobDeps & DisputeJobDeps & StripeBalanceDeps;
  readonly alerter: Alerter;
  private readonly chance: Chance;
  private readonly api: ApiServer;
  /** The payments whose message will not reach us. */
  private readonly unheard = new Set<unknown>();
  private busyUntil = 0;

  private constructor(
    { chance, logLevel = 'silent' }: WorldOptions,
    readonly time: Timeline,
    readonly standIn: StripeStandIn,
    private readonly connections: Connections,
  ) {
    const { web, worker } = connections;
    this.chance = chance.apart('stripe');
    this.log = createLogger({ level: logLevel });
    // For the pages that write into the web app's own.
    webLogger().level = logLevel;
    this.jobs = new Jobs(time, this.log, (job, run) => this.withTrouble(job, run));
    const { clock, jobs } = this;
    const tell = async ({ title }: { title: string }) => void this.alerts.push(title);
    this.alerter = createAlerter(worker, tell, { clock });
    const stripe = stripeClient(standIn.settings);
    const { ipHash } = this.keys;
    this.checkout = {
      sql: web,
      sessions: createSessionStore(web, { clock }),
      limiter: createRateLimiter(web, (scope, value) => rateLimitHash(ipHash, scope, value)),
      queue: async () => jobs,
      stripe,
      ipHash: () => ipHash,
      clientIp: (headers) => headers.get(ADDRESS_HEADER),
      origin: ORIGIN,
      clock,
      logger: this.log,
    };
    this.payments = {
      ...{ sql: worker, stripe, queue: jobs, alerter: this.alerter, clock },
      lookAgain: (look, requestId, seconds) => jobs.later('card-fee', look, requestId, seconds),
    };
    this.api = buildServer({
      logLevel,
      webhooks: stripeWebhook({
        sql: web,
        queue: {
          send: (name, envelope) => jobs.send(name, envelope),
          stop: async () => undefined,
        },
        secret: standIn.webhookSecret,
        clock,
      }),
    });
    this.startJobs();
    time.after = () => this.pickUpNews();
  }

  static async open(options: WorldOptions): Promise<World> {
    const { databaseUrl, start } = options;
    await migrate(databaseUrl);
    const time = new Timeline(start);
    const standIn = new StripeStandIn({ clock: () => time.now });
    await standIn.listen();
    const connect = (role: string | null, prepare: boolean) =>
      postgres(databaseUrl, {
        ...{ max: 3, prepare, onnotice: () => undefined },
        // Compiling a query takes longer than running it on tables of this size.
        connection: { options: `${role ? `-c role=${role} ` : ''}-c jit=off` },
      });
    const connections = {
      owner: connect(null, true),
      web: connect('sp_app', false),
      worker: connect('sp_app', true),
    };
    await openStore(connections.owner);
    return new World(options, time, standIn, connections);
  }

  async close(): Promise<void> {
    await this.api.close();
    await this.standIn.close();
    await Promise.all(Object.values(this.connections).map((one) => one.end({ timeout: 5 })));
  }

  /** As the owner of the tables. */
  get sql(): postgres.Sql {
    return this.connections.owner;
  }
  get web(): postgres.Sql {
    return this.connections.web;
  }
  get worker(): postgres.Sql {
    return this.connections.worker;
  }

  readonly clock = (): Date => this.time.now;

  /** Something happened, of which there can be news for a while. */
  stir(): void {
    this.busyUntil = this.time.now.getTime() + NEWS_FOR;
  }

  /** The jobs of `apps/worker/src/main.ts` that a sale has to do with. */
  private startJobs(): void {
    const { worker: sql, jobs, clock, alerter, payments } = this;
    // They look every ten minutes, also at night when nobody has done anything. That they find
    // nothing then is seen once in three hours.
    const idle = () => {
      const now = this.time.now.getTime();
      return now > this.busyUntil && now % (3 * HOUR) >= 10 * MINUTE;
    };
    jobs.add(cardFeeJob(payments));
    jobs.add(stripeEventJob(payments));
    jobs.schedule(paymentSweepJob(payments), { idle });
    jobs.schedule(stripeBalanceJob(payments));
    jobs.schedule(disputeAnswersJob(payments), { idle });
    jobs.schedule(openDisputesJob(payments));
    jobs.schedule(clearingJob(sql, clock));
    jobs.schedule(moneyNoticesJob({ sql, queue: jobs, clock }), { idle });
    jobs.schedule(identityChecksJob({ sql, alerter, clock }));
    // What founders decide is carried out within the hour there, and four times a day here.
    jobs.schedule(followReferralsJob({ sql, queue: jobs, origin: ORIGIN, clock }), { everyNth: 6 });
    jobs.schedule(disputeRatesJob({ sql, queue: jobs, origin: ORIGIN, clock }), { everyNth: 6 });
    jobs.schedule(fraudFlagsJob({ sql, clock }));
    // Every minute, and every five minutes there. Their deadlines are days away.
    jobs.schedule(queueRulesJob(sql, clock), { everyNth: 60 });
    jobs.schedule(refundRequestsJob({ sql, queue: jobs, clock }), { everyNth: 12 });
    // Every night there. The one of every hour goes by the clock of the database, for which a month
    // takes minutes here, so it would look at everything each time.
    for (const job of moneyCheckJobs({ sql, alerter, origin: ORIGIN, clock })) {
      if (job.name === 'ledger-checks') jobs.schedule(job, { everyNth: 7 });
    }
    jobs.add(
      messageSendJob({
        ...{ sql, company: COMPANY, origin: ORIGIN, alerter, clock },
        ourHosts: ['streamerpay.example'],
        sealing: this.keys.sealing,
        mailer: createMailer({
          // They arrive. Nobody reads them here.
          transport: { send: async ({ idempotencyKey }) => ({ id: `mail_${idempotencyKey}` }) },
          senders: {
            transactional: 'StreamerPay <hello@mail.streamerpay.example>',
            lead: 'StreamerPay <hello@news.streamerpay.example>',
          },
          company: COMPANY,
          recipient: (email) => recipientState(sql, email),
        }),
        templates: messageTemplates({
          assetsOrigin: 'https://assets.streamerpay.example',
          withdrawal: withdrawalText({ ...COMPANY, contactEmail: 'hello@streamerpay.example' }),
        }),
      }),
    );
  }

  /** Now and then Stripe does not answer when we ask about an event. The job tries again. */
  private async withTrouble(job: string, run: () => Promise<void>): Promise<void> {
    const away = job === 'stripe-event' && this.chance.happens(STRIPE.away);
    if (away) this.standIn.fail(503, /^GET/, { retry: false });
    try {
      await run();
    } finally {
      if (away) this.standIn.recover();
    }
  }

  /** Takes what has happened at Stripe since the last turn, and sends word of it on its way. */
  private pickUpNews(): void {
    const { events, calls } = this.standIn;
    // Both would hold everything that ever happened.
    calls.length = 0;
    for (const event of events.splice(0)) {
      if (isHandledStripeEvent(event.type)) this.send(event);
    }
  }

  /**
   * Stripe tells us of an event: within seconds, mostly. Some come after others that happened later,
   * and some twice, half of these as two copies at the same moment. A few about a payment page never
   * come at all: our own looks have to find those. About the rest Stripe goes on asking for days.
   */
  private send(event: StandInEvent): void {
    const { chance, deliveries, time } = this;
    deliveries.events += 1;
    this.stir();
    const lost = chance.happens(STRIPE.lost) || this.unheard.has(paymentOf(event));
    if (lost && event.type.startsWith('checkout.')) {
      deliveries.lost += 1;
      return;
    }
    const late = chance.happens(STRIPE.late);
    const twice = chance.happens(STRIPE.twice);
    const together = twice && chance.happens(0.5);
    const after = late ? chance.whole(1, 180) * MINUTE : chance.whole(1, 4) * SECOND;
    const again = chance.whole(1, 72 * 60) * MINUTE;
    if (late) deliveries.late += 1;
    if (twice) deliveries.twice += 1;
    time.join(new Date(time.now.getTime() + after), async () => {
      await Promise.all([this.arrive(event), ...(together ? [this.arrive(event)] : [])]);
      if (!twice || together) return;
      await time.wait(again);
      await this.arrive(event);
    });
  }

  /** Stripe's message that this payment was made gets lost on its way, for good. */
  neverHearOf(paymentIntentId: string): void {
    this.unheard.add(paymentIntentId);
  }

  /** One request to our webhook, signed as Stripe signs it. */
  private async arrive(event: StandInEvent): Promise<void> {
    this.stir();
    const { body, signature } = this.standIn.signed(event);
    const response = await this.api.inject({
      method: 'POST',
      url: '/webhooks/stripe',
      payload: body,
      headers: { 'content-type': 'application/json; charset=utf-8', 'stripe-signature': signature },
    });
    if (response.statusCode !== 200) {
      throw new Error(`our webhook answered ${response.statusCode} to ${event.type}`);
    }
  }
}
