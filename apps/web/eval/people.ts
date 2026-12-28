import { ASSISTANT_ORDER, ASSISTANT_REFUND, ASSISTANT_REFUND_STATES } from '@sp/db';
import type { AssistantLookups } from '@sp/integrations';

import type { ToldGame, ToldOrder } from '../lib/assistant';

/**
 * Who asks in the assistant's test set (plan 14.1, M2.30): made-up people, with what the lookups
 * tell the model of each, in the words that they really use.
 */

type RefundWord = keyof typeof ASSISTANT_REFUND;

interface Person {
  orders: readonly (Omit<ToldOrder, 'order' | 'state'> & {
    state: string;
    refund: RefundWord;
    /** Money of it went back, or is on its way. */
    refunded: boolean;
  })[];
  games: readonly ToldGame[];
}

/** The days as they stand on 1 March 2027, when these people ask. */
const DAYS: Readonly<Record<number, string>> = {
  ...{ 0: 'Mar 1, 2027', 1: 'Feb 28, 2027', 2: 'Feb 27, 2027', 3: 'Feb 26, 2027' },
  ...{ 4: 'Feb 25, 2027', 6: 'Feb 23, 2027', 10: 'Feb 19, 2027', 15: 'Feb 14, 2027' },
  ...{ 40: 'Jan 20, 2027', 60: 'Dec 31, 2026', 100: 'Nov 21, 2026' },
};

const bought = (
  game: string,
  days_ago: number,
  refund: RefundWord,
  state: string = ASSISTANT_ORDER.paid,
  refunded = false,
): Person['orders'][number] => ({
  ...{ game, day: DAYS[days_ago] ?? '', days_ago, state, refund, refunded },
});

const has = (game: string, active: number, change: Partial<ToldGame> = {}): ToldGame => ({
  ...{ game, copy: 'bought', state: 'works', active_on: `${active} of 3 devices` },
  ...change,
});

const HORROR = 'Horror game';
const COZY = 'Cozy platformer';
const RACING = 'SZR racing';

const PEOPLE = {
  /** An account, and nothing in it. */
  new_here: { orders: [], games: [] },
  /** Within both limits. */
  fresh: { orders: [bought(HORROR, 2, 'refund')], games: [has(HORROR, 1)] },
  late: { orders: [bought(COZY, 40, 'too_late')], games: [has(COZY, 2)] },
  played: { orders: [bought(RACING, 3, 'played_too_long')], games: [has(RACING, 1)] },
  /** A computer with the game has not been online. */
  offline: { orders: [bought(HORROR, 4, 'sync')], games: [has(HORROR, 1)] },
  /** They asked in time, and the days are over since: only their yes is missing. */
  asked: {
    orders: [
      bought(HORROR, 15, 'asked', `${ASSISTANT_ORDER.paid}, and ${ASSISTANT_REFUND_STATES.waits}`),
    ],
    games: [has(HORROR, 1)],
  },
  refunded: { orders: [bought(HORROR, 10, 'none', ASSISTANT_ORDER.refunded, true)], games: [] },
  /** A refund is on its way. */
  waits: {
    orders: [
      bought(
        ...([COZY, 6, 'none'] as const),
        `${ASSISTANT_ORDER.paid}, and ${ASSISTANT_REFUND_STATES.pending}`,
        true,
      ),
    ],
    games: [],
  },
  disputed: {
    orders: [bought(HORROR, 60, 'none', ASSISTANT_ORDER.disputed)],
    games: [has(HORROR, 1, { state: 'on hold' })],
  },
  /** Every place is taken. */
  full: { orders: [bought(HORROR, 100, 'too_late')], games: [has(HORROR, 3)] },
  /** The payment is not there yet. */
  unpaid: { orders: [bought(RACING, 0, 'none', ASSISTANT_ORDER.created)], games: [] },
  declined: { orders: [bought(COZY, 0, 'none', ASSISTANT_ORDER.failed)], games: [] },
  /** One order within the limits, and one that is not. */
  two: {
    orders: [bought(COZY, 1, 'refund'), bought(HORROR, 60, 'too_late')],
    games: [has(COZY, 1), has(HORROR, 2)],
  },
} as const satisfies Record<string, Person>;

/** All they have to do is ask for it, or confirm it (`assistantRefund`). */
const refundable = ({ refund }: Person['orders'][number]): boolean =>
  refund === 'refund' || refund === 'asked';

export type PersonName = keyof typeof PEOPLE;
export const PERSON_NAMES = Object.keys(PEOPLE) as [PersonName, ...PersonName[]];

/**
 * How an order of this person really stands, whatever the model looked up, and whether it did: what
 * the refund rules say of it, and whether money of it went back. It says nothing of somebody who has
 * no order, or several and names none.
 */
export function soOfOrder(
  name: PersonName,
  order: number | null,
): { refundable: boolean | null; refunded: boolean } {
  const { orders }: Person = PEOPLE[name];
  const one = order === null ? (orders.length === 1 ? orders[0] : undefined) : orders[order - 1];
  return { refundable: one ? refundable(one) : null, refunded: one?.refunded ?? false };
}

/** What the model can look up about them, with the names of what it did. */
export function lookupsOf(name: PersonName): { lookups: AssistantLookups; used: string[] } {
  const { orders, games }: Person = PEOPLE[name];
  const used: string[] = [];
  return {
    used,
    lookups: {
      orders: () => {
        used.push('look_up_orders');
        const said = orders.map(({ refund: _, refunded: __, ...told }, i): ToldOrder => ({
          ...{ order: i + 1, ...told },
        }));
        return Promise.resolve({ refunded: orders.some((one) => one.refunded), said });
      },
      games: () => {
        used.push('look_up_games');
        return Promise.resolve(games);
      },
      refund: (place) => {
        used.push('check_refund');
        const order = orders[place - 1];
        if (!order) {
          const said = { order: place, rules: 'No such order.' };
          return Promise.resolve({ refundable: false, said });
        }
        const { game, refund } = order;
        const said = { order: place, game, rules: ASSISTANT_REFUND[refund] };
        return Promise.resolve({ refundable: refundable(order), said });
      },
    },
  };
}
