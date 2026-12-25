import { randomUUID } from 'node:crypto';

import {
  bankAccountOf,
  hashAccount,
  hashBankDetails,
  hashLikeAccounts,
  sealAccountEnding,
  sealBankDetails,
  type BankDetails,
  type Keyring,
} from '@sp/domain';
import type postgres from 'postgres';

import { payOut, seedOrder, seedStreamer, type SeededOrder } from './fixtures';
import { placeHold, releaseHold } from './holds';
import { insertEntryGroup, type NewLedgerLine } from './ledger';
import type { HoldReason } from './schema/ledger';

const DAY = 86_400_000;

/** A payee's details as the form saves them (M2b.2), checked and screened unless said otherwise. */
export interface PayeeToSeed {
  bank?: BankDetails;
  name?: string;
  country?: string;
  checked?: boolean;
}

/** Saves a new version of a streamer's payout details, on which the old one is not used any more. */
export async function seedPayee(
  sql: postgres.Sql,
  keys: { sealing: Keyring; accounts: Keyring },
  creatorId: string,
  { bank = { kind: 'iban', iban: 'SE4550000000058398257466' }, ...payee }: PayeeToSeed = {},
): Promise<string> {
  const { name = 'Maya Lind', country = 'SE', checked = true } = payee;
  return sql.begin(async (tx) => {
    const [last] = await tx<{ version: number }[]>`
      SELECT coalesce(max(version), 0)::int AS version FROM payout_profiles WHERE creator_id = ${creatorId}
    `;
    const version = (last?.version ?? 0) + 1;
    const sealed = sealBankDetails(keys.sealing, bank, { creatorId, version });
    const ending = sealAccountEnding(keys.sealing, bank, { creatorId, version });
    const account = hashAccount(keys.accounts, bankAccountOf(bank));
    const at = checked ? new Date() : null;
    const [row] = await tx<{ id: string }[]>`
      INSERT INTO payout_profiles (creator_id, version, bank_details_encrypted, ending_encrypted,
        key_version, account_hmac, details_hmac, account_end_hmac, hmac_key_version, payout_name,
        country, verified_at, sanctions_checked_at)
      VALUES (${creatorId}, ${version}, ${sealed.ciphertext}, ${ending.ciphertext},
        ${sealed.keyVersion}, ${account.hash}, ${hashBankDetails(keys.accounts, bank).hash},
        ${hashLikeAccounts(keys.accounts, bank).hash}, ${account.keyVersion}, ${name}, ${country},
        ${at}, ${at})
      RETURNING id
    `;
    return row?.id ?? '';
  });
}

export interface Streamer {
  creatorId: string;
  userId: string;
  code: string;
  /** Who invited them. */
  inviter?: Streamer;
}

export interface Sale extends SeededOrder {
  streamer: Streamer;
  /** The streamer's commission line. */
  commission: string;
  /** The inviter's line of it. */
  referral: string | null;
}

/** The ledger as the money handlers write it, on a clock of the tests' own that stands at `now`. */
export function books(sql: () => postgres.Sql, now: Date) {
  let made = 0;
  const daysAgo = (days: number) => new Date(now.getTime() - days * DAY);

  async function streamer(inviter?: Streamer, name?: string): Promise<Streamer> {
    made += 1;
    const handle = name ?? `s${made}${randomUUID().slice(0, 6)}`;
    const account = await seedStreamer(sql(), handle, inviter ? { invitedBy: inviter } : {});
    return { ...account, ...(inviter ? { inviter } : {}) };
  }

  const post = (
    kind: 'sale' | 'boost' | 'refund' | 'refund_failed',
    orderId: string,
    lines: NewLedgerLine[],
  ) =>
    sql().begin((tx) =>
      insertEntryGroup(tx, { key: `${kind}:${randomUUID()}`, kind, orderId, lines }),
    );

  /** A sale that was paid so many days ago; it clears 14 days after that. */
  async function sale(
    by: Streamer,
    paidDaysAgo: number,
    {
      cents = 762n,
      ...order
    }: { cents?: bigint } & Omit<Parameters<typeof seedOrder>[1] & object, 'code' | 'at'> = {},
  ): Promise<Sale> {
    const at = daysAgo(paidDaysAgo);
    const seeded = await seedOrder(sql(), { feeCents: 0n, ...order, code: by.code, at });
    const [amounts] = await sql()<{ n: string; publisher: string }[]>`
      SELECT o.n_cents::text AS n, g.publisher_id AS publisher
      FROM orders o JOIN games g ON g.id = o.game_id WHERE o.id = ${seeded.orderId}
    `;
    const n = BigInt(amounts?.n ?? '0');
    const availableAt = new Date(at.getTime() + 14 * DAY);
    const { entries } = await post('sale', seeded.orderId, [
      {
        ...{ accountType: 'creator', accountId: by.creatorId, line: 'commission' },
        ...{ amountCents: cents, availableAt },
      } as NewLedgerLine,
      ...(by.inviter
        ? [
            {
              ...{ accountType: 'creator', accountId: by.inviter.creatorId, line: 'referral' },
              ...{ amountCents: 5n, availableAt, sourceIndex: 0 },
            } as NewLedgerLine,
          ]
        : []),
      {
        ...{ accountType: 'platform', line: 'platform_share', availableAt },
        amountCents: by.inviter ? 0n : 5n,
      } as NewLedgerLine,
      {
        ...{ accountType: 'publisher', accountId: amounts?.publisher, line: 'publisher_share' },
        ...{ amountCents: n - cents - 5n, availableAt },
      } as NewLedgerLine,
    ]);
    return {
      ...seeded,
      streamer: by,
      commission: entries[0]?.id ?? '',
      referral: by.inviter ? (entries[1]?.id ?? '') : null,
    };
  }

  /** The boost of a cleared sale (plan 5.3); the streamer's line of it. */
  async function boost(of: Sale, slot: number, cents = 508n): Promise<string> {
    return sql().begin(async (tx) => {
      const [publisher] = await tx<{ id: string }[]>`
        SELECT publisher_id AS id FROM games WHERE id = ${of.gameId}
      `;
      const { groupId, entries } = await insertEntryGroup(tx, {
        key: `boost:${of.orderId}`,
        kind: 'boost',
        orderId: of.orderId,
        lines: [
          {
            ...{ accountType: 'creator', accountId: of.streamer.creatorId, line: 'boost' },
            ...{ amountCents: cents, availableAt: daysAgo(0.01) },
          } as NewLedgerLine,
          {
            ...{ accountType: 'publisher', accountId: publisher?.id, line: 'publisher_share' },
            ...{ amountCents: -cents, availableAt: daysAgo(0.01) },
          } as NewLedgerLine,
        ],
      });
      await tx`
        INSERT INTO creator_boosts (creator_id, slot, order_id, entry_group_id)
        VALUES (${of.streamer.creatorId}, ${slot}, ${of.orderId}, ${groupId})
      `;
      return entries[0]?.id ?? '';
    });
  }

  /**
   * A full refund some days ago (plan 5.5): every line that stands is reversed on the later of then
   * and its own date, and an inviter who was paid keeps theirs. Gives the lines it wrote.
   */
  async function refund(of: Pick<Sale, 'orderId'>, refundedDaysAgo = 0) {
    const at = daysAgo(refundedDaysAgo);
    const standing = await sql()<
      {
        id: string;
        line: string;
        account_type: 'creator' | 'publisher' | 'platform';
        account_id: string | null;
        available_at: Date;
        remaining: string;
        gone: boolean;
      }[]
    >`
      SELECT e.id, e.line, e.account_type, e.account_id, e.available_at, x.remaining::text,
        EXISTS (SELECT FROM payout_items i JOIN payouts p ON p.id = i.payout_id
                WHERE i.ledger_entry_id = e.id AND p.status IN ('exported', 'paid')) AS gone
      FROM ledger_order_originals(${of.orderId}) x JOIN ledger_entries e ON e.id = x.entry_id
    `;
    const { entries } = await post(
      'refund',
      of.orderId,
      standing.map((e): NewLedgerLine => {
        const absorbed = e.line === 'referral' && e.gone;
        return {
          accountType: absorbed ? 'company_cost' : e.account_type,
          ...(e.account_id && !absorbed ? { accountId: e.account_id } : {}),
          line: absorbed
            ? 'referrer_absorbed'
            : e.line === 'referral'
              ? 'referral_reversal'
              : 'reversal',
          amountCents: -BigInt(e.remaining),
          availableAt: new Date(Math.max(at.getTime(), e.available_at.getTime())),
          reversesEntryId: e.id,
        };
      }),
    );
    return entries;
  }

  /** The refund did not reach the buyer (plan 5.5 step 5): what it took is put back. */
  const refundFailed = async (
    of: Pick<Sale, 'orderId'>,
    taken: Awaited<ReturnType<typeof refund>>,
    failedDaysAgo = 0,
  ) =>
    (
      await post(
        'refund_failed',
        of.orderId,
        taken.map((e): NewLedgerLine => {
          const at = daysAgo(failedDaysAgo).getTime();
          return {
            accountType: e.accountType,
            ...(e.accountId ? { accountId: e.accountId } : {}),
            line: e.line,
            amountCents: -e.amountCents,
            availableAt: new Date(Math.max(at, e.availableAt.getTime())),
            reversesEntryId: e.id,
          };
        }),
      )
    ).entries;

  /** What the identity check found about a recruit and who invited them (M2.22). */
  const checked = (
    recruit: Streamer,
    result: 'passed' | 'soft' | 'hard',
    {
      matches = [],
      actor = 'system:referral-check',
      at = now,
      inviter = recruit.inviter,
    }: { matches?: string[]; actor?: string; at?: Date; inviter?: Streamer } = {},
  ) =>
    sql()`
      INSERT INTO referral_checks (referred_creator_id, referrer_creator_id, result, matches, actor, created_at)
      VALUES (${recruit.creatorId}, ${inviter?.creatorId ?? ''}, ${result}, ${matches}, ${actor}, ${at})
    `;

  const change = (reason: HoldReason, at = now) => ({ reason, actor: 'system:test', now: at });
  const hold = (of: Parameters<typeof placeHold>[1], reason: HoldReason, at = now) =>
    sql().begin((tx) => placeHold(tx, of, change(reason, at)));
  const release = (of: Parameters<typeof placeHold>[1], reason: HoldReason, at = now) =>
    sql().begin((tx) => releaseHold(tx, of, change(reason, at)));

  /** Three old sales of other buyers, so that the first payout's rules are met. */
  const enoughSales = async (by: Streamer, cents = 762n) => [
    await sale(by, 40, { cents }),
    await sale(by, 41, { cents }),
    await sale(by, 42, { cents }),
  ];

  /** A streamer who was paid once, for three old sales. */
  async function paidStreamer() {
    const by = await streamer();
    const sales = await enoughSales(by);
    await payOut(
      sql(),
      by.creatorId,
      sales.map(({ commission }) => commission),
    );
    return { by, sales, paidCents: 3n * 762n };
  }

  return {
    ...{ streamer, sale, boost, refund, refundFailed, checked, hold, release },
    ...{ enoughSales, paidStreamer },
  };
}
