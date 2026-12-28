import { DISPUTE_HOLD, terms } from '@sp/config';
import {
  invitedStreamers,
  ownPurchases,
  payoutProgress,
  saleRows,
  seenMoney,
  shownBalances,
  type GivenBackBy,
  type HeldReason,
  type InvitedStreamers,
  type LineState,
  type Recap,
  type SaleRow,
  type SaleRowKind,
  type SeenMoney,
  type ShownBalances,
} from '@sp/db';
import { payoutBar, payoutDay, type PayoutBar, type PayoutProgress } from '@sp/domain';
import { formatDate, formatMoney, type DateContext } from '@sp/ui/format';

import { webSql } from './db';
import { latestRecap } from './recap';

/**
 * A streamer's money on their dashboard (plan 5.6, 9.4; design 7.2, 9.4; Creator Terms 13): what is
 * where, and every sale with their code. Each amount is a line of the ledger or the database's sum
 * of such lines, and nothing here adds any up.
 *
 * What goes to the browser are days and words. No time and no ID of an order goes there: with those a
 * streamer, or whoever sees their screen, could work out who it was that bought.
 */

/** What of it a page shows: so many rows of the sale list after the first `skip`. */
export interface MoneyPart {
  skip?: number;
  limit: number;
  /** The recap of their last stream or video as well, for Home. */
  recap?: boolean;
}

export interface CreatorMoney {
  balances: ShownBalances;
  /** How far they are from their next payout. */
  progress: PayoutProgress;
  sales: { rows: SaleRow[]; more: boolean };
  invited: InvitedStreamers;
  own: Awaited<ReturnType<typeof ownPurchases>>;
  /** Null when there is none, or none was asked for. */
  recap: Recap | null;
  /** What they last saw of it. */
  seen: SeenMoney;
}

interface Books {
  sql: ReturnType<typeof webSql>;
  now: Date;
}

const books = (): Books => ({ sql: webSql(), now: new Date() });

/** Everything that is read sees the books as they were when it began. */
const ONE_LOOK = 'isolation level repeatable read read only';

/** One look at the books for all of it, so that the figures and the list cannot disagree. */
export function creatorMoney(
  creatorId: string,
  { skip = 0, limit, recap = false }: MoneyPart,
  { sql, now }: Books = books(),
): Promise<CreatorMoney> {
  return sql.begin(ONE_LOOK, async (tx) => {
    const balances = await shownBalances(tx, creatorId, now);
    return {
      balances,
      progress: await payoutProgress(tx, { creatorId, now, shown: balances }),
      sales: await saleRows(tx, { creatorId, now, skip, limit }),
      invited: await invitedStreamers(tx, creatorId),
      own: await ownPurchases(tx, creatorId),
      recap: recap ? await latestRecap(tx, { creatorId, now }) : null,
      seen: await seenMoney(tx, creatorId),
    };
  });
}

/** What `invitedView` needs of it, for a page that shows nothing else. */
export function moneyFromInvited(
  creatorId: string,
  { sql, now }: Books = books(),
): Promise<Pick<CreatorMoney, 'balances' | 'invited'>> {
  return sql.begin(ONE_LOOK, async (tx) => ({
    balances: await shownBalances(tx, creatorId, now),
    invited: await invitedStreamers(tx, creatorId),
  }));
}

/** Who reads it: how they read dates, and what streamer-safe mode keeps back from them. */
export interface MoneyReader {
  dates: DateContext;
  /** Gives null instead of a private value while the mode is on (`hidePrivate`). */
  hide: <T>(value: T) => T | null;
}

/** A text that says less while streamer-safe mode is on (design 8.1). */
export interface Discreet {
  safe: string;
  /** Null when the server kept it back. */
  full: string | null;
}

/** What a streamer has in one state. The amount is null while streamer-safe mode keeps it back. */
export interface StateAmount {
  state: LineState;
  cents: bigint | null;
}

export interface BalanceView {
  /** What the next payout comes to so far. Below zero after a refund of what was paid out. */
  clearedCents: bigint | null;
  /** What is not theirs to have yet, each with what it waits for. */
  waiting: (StateAmount & { meaning: string })[];
  /** What is on its way to their bank, and what has arrived. Only what there is. */
  sent: StateAmount[];
}

/** What is on hold, why and since when; null while streamer-safe mode keeps it back. */
export type HoldsView = { cents: bigint; text: string }[] | null;

/** The payout bar, with its words and whole percents, which stay in streamer-safe mode. */
export interface PayoutBarView extends PayoutBar {
  /** What is there for the next payout, cleared and pending; null while hidden. */
  cents: bigint | null;
  /** Only when something is on hold. */
  held: { cents: bigint | null } | null;
  /**
   * There is money, and nowhere to send it (plan 7.4): they add their bank details, or check them
   * after their bank sent a payout back, which is no news for their viewers.
   */
  bankDetails: 'add' | 'check' | null;
}

export interface SaleRowView {
  game: SaleRow['game'];
  day: string;
  state: LineState;
  /** What the state means for this row, in a sentence (design 9.4). */
  meaning: Discreet;
  cents: bigint | null;
  /** What a streamer should know of it without asking: why, when, which payout. */
  note: Discreet | null;
}

export interface InvitedView extends InvitedStreamers {
  /** What those they invited bring them, all together, by state: only what there is. */
  amounts: StateAmount[];
  /** The day that this stands at, while it moves once a month. */
  asOf: string | null;
}

/** Orders that count as their own, by game and month (Creator Terms 13.1). */
export interface OwnPurchasesView {
  game: SaleRow['game'];
  month: string;
  orders: number;
}

/**
 * Why money waits (Creator Terms 27.2, 27.3), to stand after a colon. It never says who bought,
 * where, or for how much.
 */
const HELD_FOR: Readonly<Record<HeldReason, string>> = {
  radar_elevated: 'the card processor rated the payment as higher risk',
  partial_refund: 'part of the payment was refunded',
  partial_dispute: 'part of the payment was disputed',
  // It blames nobody: it can be somebody else’s doing.
  fraud_review: 'we’re checking for signs of fraud',
  stolen_card: 'the payment was probably made with a stolen card',
  refund_pending: 'the payment is being refunded',
  dispute_rate: `more than ${DISPUTE_HOLD.percent}% of your sales in the last ${DISPUTE_HOLD.days} days were disputed, and at least ${DISPUTE_HOLD.atLeast} of them`,
  bank_change: 'your bank details are new',
  details_check: 'we’re checking that your bank details came from you',
  sanctions_match: 'your name matches a name on a sanctions list',
  tax_information: 'we need tax information from you',
  suspension: 'your account is suspended',
  referral_check: 'we’re checking that you and a streamer you invited are two different people',
};

/** Why a row is there at all, for one that is not a sale (12.8, 8.3). */
const BECAUSE: Readonly<Record<Exclude<SaleRowKind, 'sale' | 'boost'>, string>> = {
  refund: 'The buyer got a refund',
  dispute_withdrawn: 'The buyer disputed the payment',
  reattribution: 'Self purchase',
  refund_failed: 'The refund didn’t go through, so this sale counts again',
  dispute_reinstated: 'We won the dispute, so this sale counts again',
  entered_anew: 'Cancels a reversal that we entered again',
  // It credits a sale after all, or takes one back that was none (8.4, 8.6).
  correction: 'We corrected this sale',
};

const BOTH_STAY = 'Both lines stay here so the math adds up.';

/**
 * What the two lines mean that took a sale back after its payout and gave it back. Together they come
 * to nothing, so nothing comes off a payout.
 */
const STANDS: Readonly<Record<GivenBackBy, string>> = {
  refund_failed: `The refund didn’t go through, so this sale still counts. ${BOTH_STAY}`,
  dispute_reinstated: `We won the dispute, so this sale still counts. ${BOTH_STAY}`,
};

/** What anything means that was taken back once more after it had been given back. */
const IN_THE_END = 'This sale was cancelled in the end. Every line stays here so the math adds up.';

/** What the state of a sale that came to nothing means, by what took it back. */
const GONE: Readonly<Record<Exclude<SaleRowKind, 'sale' | 'boost'>, string>> = {
  refund: `The buyer got a refund, so this sale was cancelled. ${BOTH_STAY}`,
  dispute_withdrawn: `The buyer disputed the payment, so this sale was cancelled. ${BOTH_STAY}`,
  reattribution: `This counts as your own purchase, and those pay no commission. ${BOTH_STAY}`,
  correction: `We looked at this sale again, and it earns no commission. ${BOTH_STAY}`,
  refund_failed: IN_THE_END,
  dispute_reinstated: IN_THE_END,
  entered_anew: IN_THE_END,
};

/** What a cleared sale waits for before the first payout (T25). */
const RESERVED = `Counts toward your first payout once it’s ${terms.first_payout_min_age_days} days old and you have sales from ${terms.first_payout_min_buyers} different buyers.`;

/** A day of the calendar, which is the same wherever it is read. */
const calendarDay = (day: Date, dates: DateContext): string =>
  formatDate(day, { ...dates, timeZone: 'UTC' });

/** A batch by the day it is prepared on. */
const batchOf = (period: string, dates: DateContext): string =>
  `${calendarDay(payoutDay(period), dates)} batch`;

/** What a row’s state means. `safe`: as far as a streamer’s viewers may read it. */
function meaning(row: SaleRow, dates: DateContext, safe: boolean): string {
  const { state, clears, held, payout } = row;
  const day = (date: Date) => formatDate(date, dates);
  const off = row.cents < 0n;
  const reference = safe ? null : payout?.bankReference;
  if (clears) {
    return `In the ${clears.windowDays}-day refund window. Clears on ${day(clears.at)}.`;
  }
  if (held) {
    const why = safe ? '' : `: ${HELD_FOR[held.reason]}`;
    return `We’re running a check${why}. On hold since ${day(held.since)}. Nothing to do unless we email you.`;
  }
  if (payout?.paidAt) {
    const on = day(payout.paidAt);
    if (off) return `Taken off what we sent on ${on}.`;
    return `Sent on ${on}.${reference ? ` Bank reference ${reference}.` : ''}`;
  }
  if (payout) {
    return `${off ? 'Taken off' : 'On its way in'} the ${batchOf(payout.period, dates)}.`;
  }
  if (state === 'reserved') return RESERVED;
  if (state === 'cleared') {
    return off
      ? 'It comes off your next payout. We never take money from your bank.'
      : 'Yours. It goes out with your next payout.';
  }
  if (row.givenBackBy) return row.takenAgain ? IN_THE_END : STANDS[row.givenBackBy];
  const by = row.takenBackBy ?? row.kind;
  if (safe || by === 'sale' || by === 'boost') return `This sale was cancelled. ${BOTH_STAY}`;
  return GONE[by];
}

/** What stands beside a row, in short; empty when its state says it all. */
function noteOf(row: SaleRow, dates: DateContext, safe: boolean): string {
  const { kind, clears, held, payout } = row;
  const day = (date: Date) => formatDate(date, dates);
  const off = row.cents < 0n;
  const reference = off || safe ? null : payout?.bankReference;
  const said: string[] = [];
  if (row.about === 'boost') said.push('Launch boost');
  const because = row.takenBackBy ?? (kind === 'sale' || kind === 'boost' ? null : kind);
  // That they bought it themselves is between them and us.
  if (because) said.push(safe && because === 'reattribution' ? 'Taken back' : BECAUSE[because]);
  if (clears && !off) said.push(`Clears on ${day(clears.at)}`);
  if (held) {
    said.push(`On hold since ${day(held.since)}${safe ? '' : `: ${HELD_FOR[held.reason]}`}`);
  }
  if (payout?.paidAt) {
    said.push(`${off ? 'Taken off what we sent on' : 'Sent on'} ${day(payout.paidAt)}`);
  } else if (payout) {
    said.push(`${off ? 'Taken off' : 'In'} the ${batchOf(payout.period, dates)}`);
  } else if (off && row.state === 'cleared') {
    said.push('Comes off your next payout');
  }
  if (reference) said.push(`Bank reference ${reference}`);
  return said.join(' · ');
}

export function saleRowView(row: SaleRow, { dates, hide }: MoneyReader): SaleRowView {
  const discreet = (say: (safe: boolean) => string): Discreet => ({
    safe: say(true),
    full: hide(say(false)),
  });
  return {
    game: row.game,
    day: formatDate(row.at, dates),
    state: row.state,
    meaning: discreet((safe) => meaning(row, dates, safe)),
    cents: hide(row.cents),
    note: noteOf(row, dates, false) === '' ? null : discreet((safe) => noteOf(row, dates, safe)),
  };
}

export function balanceView(balances: ShownBalances, { hide }: MoneyReader): BalanceView {
  const { pendingCents, heldCents, reservedCents, inPayoutCents, paidCents, firstPayout } =
    balances;
  const sent = [
    { state: 'in_payout' as const, cents: inPayoutCents },
    { state: 'paid' as const, cents: paidCents },
  ];
  return {
    clearedCents: hide(balances.clearedCents),
    waiting: [
      { state: 'pending', cents: hide(pendingCents), meaning: 'In the refund window.' },
      { state: 'held', cents: hide(heldCents), meaning: 'Waits for a check.' },
      ...(firstPayout
        ? [{ state: 'reserved' as const, cents: hide(reservedCents), meaning: RESERVED }]
        : []),
    ],
    sent: sent
      .filter(({ cents }) => cents !== 0n)
      .map(({ state, cents }) => ({ state, cents: hide(cents) })),
  };
}

/** What they last saw, for a figure that has risen since then to count up from (design 6.2). */
export const seenView = (seen: SeenMoney, { hide }: MoneyReader): SeenMoney => ({
  clearedCents: hide(seen.clearedCents),
  pendingCents: hide(seen.pendingCents),
  reservedCents: hide(seen.reservedCents),
  bar: seen.bar,
});

export const holdsView = ({ holds }: ShownBalances, { dates, hide }: MoneyReader): HoldsView =>
  hide(
    holds.map(({ reason, since, cents }) => ({
      cents,
      text: `On hold${since ? ` since ${formatDate(since, dates)}` : ''}: ${HELD_FOR[reason]}.`,
    })),
  );

/** The payout bar (plan 9.10): the words and numbers of `payoutBar`, and the amounts beside them. */
export function payoutBarView(
  { balances, progress }: Pick<CreatorMoney, 'balances' | 'progress'>,
  { dates, hide }: MoneyReader,
): PayoutBarView {
  const { payTo, minimumCents } = progress;
  const there = progress.clearedCents + progress.pendingCents;
  const { facts, ...bar } = payoutBar(progress, {
    moment: (at) => formatDate(at, dates),
    day: (day) => calendarDay(day, dates),
  });
  return {
    ...bar,
    facts: [`of ${formatMoney(minimumCents)}`, ...facts],
    // Below zero there is nothing for a payout yet. The balance above it says by how much.
    cents: hide(there > 0n ? there : 0n),
    held: balances.heldCents > 0n ? { cents: hide(balances.heldCents) } : null,
    bankDetails:
      there <= 0n
        ? null
        : payTo === 'nowhere'
          ? 'add'
          : payTo === 'sent back'
            ? hide('check')
            : null,
  };
}

/** What the streamers they invited come to (12.6): how many, and one total by state. */
export function invitedView(
  { invited, balances }: Pick<CreatorMoney, 'invited' | 'balances'>,
  { dates, hide }: MoneyReader,
): InvitedView | null {
  const { shares } = balances;
  if (invited.signedUp === 0 && !shares) return null;
  const amounts: [LineState, bigint | undefined][] = [
    ['pending', shares?.pendingCents],
    ['held', shares?.heldCents],
    ['reserved', shares?.reservedCents],
    ['cleared', shares?.clearedCents],
    ['in_payout', shares?.inPayoutCents],
    ['paid', shares?.paidCents],
    ['reversed', shares?.reversedCents],
  ];
  return {
    ...invited,
    amounts: amounts.flatMap(([state, cents]) => (cents ? [{ state, cents: hide(cents) }] : [])),
    asOf: shares?.asOf ? formatDate(shares.asOf, dates) : null,
  };
}

/** The orders that count as their own, by game and month, the newest first; null while hidden. */
export function ownPurchasesView(
  own: CreatorMoney['own'],
  { dates, hide }: MoneyReader,
): OwnPurchasesView[] | null {
  const months = new Intl.DateTimeFormat(dates.locale, {
    ...{ month: 'long', year: 'numeric' },
    timeZone: dates.timeZone,
  });
  const found: OwnPurchasesView[] = [];
  for (const { game, paidAt } of own) {
    const month = months.format(paidAt);
    const same = found.find((one) => one.month === month && one.game.slug === game.slug);
    if (same) same.orders += 1;
    else found.push({ game, month, orders: 1 });
  }
  return hide(found);
}
