import type { Keyring, SupportAuthor, SupportTopic } from '@sp/domain';
import type postgres from 'postgres';

import { licenceCaseRecords, type LicenceCaseRecord } from './account-export';
import { minutesIn } from './play';
import { refundCause, type RefundCause } from './refunds';
import { supportMessages } from './support';
import { recipientState, type EmailPreferences, type SuppressionReason } from './suppressions';

/** Dollars and cents as a text, "29.99": a file has no slots, and a number would lose its zeros. */
type Dollars = string;

/**
 * What somebody gets when they export the data of their account (plan 14.1; policy 22.2, Buyer Terms
 * 4.8): the account, their orders, games and devices, the cases about their licences, and what they and
 * support wrote to each other.
 * Left out, as the policy says (22.3): fraud checks and hashes, and what a streamer's own export has
 * (`exportCreator`). Anybody who reads the account's mailbox gets this file, and that one only by
 * signing in with Twitch or Google.
 */
export interface BuyerExport {
  account: {
    email: string;
    since: Date;
    /** The accounts they sign in with besides their email address. None while they are a streamer. */
    signIns: { with: 'twitch' | 'google'; id: string; since: Date }[];
    termsAccepted: { document: string; version: string; at: Date }[];
    emailChoices: EmailPreferences & { stopped: SuppressionReason | null };
  };
  orders: {
    id: string;
    game: string;
    status: string;
    placedAt: Date;
    paidAt: Date | null;
    /** The streamer's code they used. */
    code: string | null;
    currency: 'USD';
    listPrice: Dollars;
    discount: Dollars;
    price: Dollars;
    /** Null until it was paid. */
    tax: Dollars | null;
    total: Dollars | null;
    /** What the sales tax was based on. */
    taxedIn: { country: string | null; state: string | null };
    /** When they asked for the download at once, in the EU and the UK. */
    gaveUpWithdrawalAt: Date | null;
    agreedTo: { buyerTerms: string; refundPolicy: string; gameLicence: string };
    refunds: { amount: Dollars; status: string; cause: RefundCause; at: Date }[];
    disputes: { amount: Dollars; status: string; at: Date }[];
    /** Payments for a game that they had paid for already. */
    paidAgain: { total: Dollars; at: Date }[];
  }[];
  games: {
    game: string;
    /** `purchase`, or what they got it for free as. */
    kind: 'purchase' | 'creator' | 'playtest' | 'review';
    since: Date;
    status: 'active' | 'suspended' | 'revoked';
    endedAt: Date | null;
    minutesPlayed: number;
    downloads: { version: string; platform: string; at: Date }[];
    devices: {
      name: string;
      platform: string;
      activatedAt: Date;
      lastSeenAt: Date;
      removedAt: Date | null;
    }[];
  }[];
  support: {
    /** What stands in the subject of our emails about it. */
    reference: string;
    about: SupportTopic;
    game: string | null;
    order: string | null;
    messages: { at: Date; by: SupportAuthor; subject: string | null; text: string | null }[];
  }[];
  /** Cases about the licence of a game that they have or had (Game Licence 14). */
  licenceCases: LicenceCaseRecord[];
  /** Our emails about their orders and their account, by the template each was made from. */
  emails: { sentAt: Date; to: string; template: string }[];
}

type Order = BuyerExport['orders'][number];
type Copy = BuyerExport['games'][number];
type Owned<Row> = Row & { owner: string };

/** The rows of each order or copy, by its ID, in the order they came in. */
function byOwner<Row extends object>(rows: readonly Owned<Row>[]): (owner: string) => Row[] {
  const of = new Map<string, Row[]>();
  for (const { owner, ...row } of rows) {
    const mine = of.get(owner) ?? [];
    mine.push(row as unknown as Row);
    of.set(owner, mine);
  }
  return (owner) => of.get(owner) ?? [];
}

/** More than anybody writes, and the end of whatever a program does. */
const MESSAGES_OF_A_THREAD = 1000;

const dollars = (sql: postgres.TransactionSql, cents: postgres.Fragment) =>
  sql`to_char(${cents}::numeric / 100, 'FM999999999999990.00')`;

/** All of it as of one moment. Null for an account that was deleted. */
export async function exportBuyer(
  sql: postgres.Sql,
  sealing: Keyring,
  { userId, now }: { userId: string; now: Date },
): Promise<BuyerExport | null> {
  const read = async (tx: postgres.TransactionSql): Promise<BuyerExport | null> => {
    const [account] = await tx<{ email: string; since: Date }[]>`
      SELECT email, created_at AS since FROM users
      WHERE id = ${userId} AND deleted_at IS NULL AND email IS NOT NULL
    `;
    if (!account) return null;
    const mail = await recipientState(tx, account.email, now);
    const theirs = tx`SELECT id FROM orders WHERE buyer_user_id = ${userId}`;
    /** They have a streamer's account as well, whose export has the rest. */
    const streams = tx`EXISTS (
      SELECT FROM creators WHERE user_id = ${userId} AND status <> 'closed')`;
    const refunds = byOwner(
      await tx<Owned<Order['refunds'][number]>[]>`
        SELECT r.order_id AS owner, ${dollars(tx, tx`r.amount_cents`)} AS amount, r.status,
               ${refundCause(tx)} AS cause, r.created_at AS at
        FROM refunds r WHERE r.order_id IN (${theirs}) ORDER BY r.created_at, r.id
      `,
    );
    const disputes = byOwner(
      await tx<Owned<Order['disputes'][number]>[]>`
        SELECT order_id AS owner, ${dollars(tx, tx`amount_cents`)} AS amount, status, created_at AS at
        FROM disputes WHERE order_id IN (${theirs}) ORDER BY created_at, id
      `,
    );
    const paidAgain = byOwner(
      await tx<Owned<Order['paidAgain'][number]>[]>`
        SELECT order_id AS owner, ${dollars(tx, tx`total_cents`)} AS total, paid_at AS at
        FROM second_payments WHERE order_id IN (${theirs}) ORDER BY paid_at, payment_intent_id
      `,
    );
    const orders = await tx<Omit<Order, 'refunds' | 'disputes' | 'paidAgain'>[]>`
      SELECT o.id, g.title AS game, o.status, o.created_at AS "placedAt", o.paid_at AS "paidAt",
        o.snapshot #>> '{code,code}' AS code, 'USD' AS currency,
        ${dollars(tx, tx`o.list_price_cents`)} AS "listPrice",
        ${dollars(tx, tx`o.discount_cents`)} AS discount,
        ${dollars(tx, tx`o.price_cents`)} AS price,
        ${dollars(tx, tx`o.tax_cents`)} AS tax, ${dollars(tx, tx`o.total_cents`)} AS total,
        jsonb_build_object('country', o.tax_country, 'state', o.tax_state) AS "taxedIn",
        o.withdrawal_consent_at AS "gaveUpWithdrawalAt",
        jsonb_build_object(
          'buyerTerms', o.snapshot #>> '{legal,buyer_terms}',
          'refundPolicy', o.snapshot #>> '{legal,refund_policy}',
          'gameLicence', o.snapshot #>> '{legal,game_licence}'
        ) AS "agreedTo"
      FROM orders o JOIN games g ON g.id = o.game_id
      WHERE o.buyer_user_id = ${userId} ORDER BY o.created_at, o.id
    `;
    const copies = tx`SELECT id FROM entitlements WHERE user_id = ${userId}`;
    const downloads = byOwner(
      await tx<Owned<Copy['downloads'][number]>[]>`
        SELECT d.entitlement_id AS owner, l.version, l.platform, d.created_at AS at
        FROM downloads d JOIN releases l ON l.id = d.release_id
        WHERE d.entitlement_id IN (${copies}) ORDER BY d.created_at, d.id
      `,
    );
    const devices = byOwner(
      await tx<Owned<Copy['devices'][number]>[]>`
        SELECT entitlement_id AS owner, device_name AS name, platform, first_seen AS "activatedAt",
               last_seen AS "lastSeenAt", removed_at AS "removedAt"
        FROM devices WHERE entitlement_id IN (${copies}) ORDER BY first_seen, id
      `,
    );
    const games = await tx<(Omit<Copy, 'downloads' | 'devices'> & { id: string })[]>`
      SELECT e.id, g.title AS game, e.kind, e.created_at AS since, e.status,
        e.revoked_at AS "endedAt",
        e.earlier_minutes + (
          SELECT ${minutesIn(tx, tx`range_agg(p.covered)`)} FROM play_sessions p
          WHERE p.entitlement_id = e.id
        ) AS "minutesPlayed"
      FROM entitlements e JOIN games g ON g.id = e.game_id
      WHERE e.user_id = ${userId} ORDER BY e.created_at, e.id
    `;
    const threads = await tx<(Omit<BuyerExport['support'][number], 'messages'> & { id: string })[]>`
      SELECT t.id, t.reference, t.topic AS about, g.title AS game, t.order_id AS order
      FROM support_threads t LEFT JOIN orders o ON o.id = t.order_id
      LEFT JOIN entitlements e ON e.id = t.entitlement_id
      LEFT JOIN games g ON g.id = coalesce(o.game_id, e.game_id)
      WHERE t.buyer_user_id = ${userId} ORDER BY t.created_at, t.id
    `;
    const support: BuyerExport['support'] = [];
    for (const { id, ...thread } of threads) {
      const { messages } = await supportMessages(tx, sealing, id, MESSAGES_OF_A_THREAD);
      support.push({
        ...thread,
        messages: messages.map(({ at, author, words }) => ({
          ...{ at, by: author, subject: words?.subject ?? null, text: words?.text ?? null },
        })),
      });
    }
    return {
      account: {
        ...account,
        signIns: await tx<BuyerExport['account']['signIns']>`
          SELECT provider AS with, provider_subject AS id, created_at AS since
          FROM oauth_identities WHERE user_id = ${userId} AND NOT ${streams}
          ORDER BY created_at, id
        `,
        termsAccepted: await tx<BuyerExport['account']['termsAccepted']>`
          SELECT document, version, accepted_at AS at FROM terms_acceptances
          WHERE user_id = ${userId} AND NOT (document = 'creator' AND ${streams})
          ORDER BY accepted_at, id
        `,
        emailChoices: { stopped: mail.suppression, ...mail.preferences },
      },
      orders: orders.map((order) => ({
        ...order,
        refunds: refunds(order.id),
        disputes: disputes(order.id),
        paidAgain: paidAgain(order.id),
      })),
      games: games.map(({ id, ...copy }) => ({
        ...copy,
        downloads: downloads(id),
        devices: devices(id),
      })),
      support,
      licenceCases: await licenceCaseRecords(tx, userId),
      emails: await tx<BuyerExport['emails']>`
        SELECT m.sent_at AS "sentAt", m.recipient AS to, m.template_id AS template FROM messages m
        LEFT JOIN support_messages s ON s.id = m.support_message_id
        LEFT JOIN support_threads t ON t.id = s.thread_id
        LEFT JOIN orders o ON o.id = m.order_id
        WHERE (o.buyer_user_id = ${userId} OR t.buyer_user_id = ${userId}
               OR m.news_user_id = ${userId}) AND m.sent_at IS NOT NULL
        ORDER BY m.sent_at, m.id
      `,
    };
  };
  return sql.begin(
    'ISOLATION LEVEL REPEATABLE READ READ ONLY',
    read,
  ) as Promise<BuyerExport | null>;
}
