import {
  findBatches,
  findCreators,
  findLeads,
  findOrders,
  findPeople,
  type BatchHit,
  type BatchStatus,
  type CreatorRow,
  type FoundPerson,
  type LeadRow,
  type OrderHit,
  type OrderStatus,
} from '@sp/db';
import { formatDate, type DateContext } from '@sp/ui/format';
import { z } from 'zod';

import { STANDING } from '../chrome/creator-copy';
import { LEAD_STATUS } from '../chrome/lead-copy';
import { personKind } from '../chrome/person-copy';
import { parse, plainText, webConsoleDeps, withConsole, type ConsoleDeps } from './console';
import { personPath } from './paths';
import { readerDateContext } from './reader';

/** Something that the console's search found: a page to open, and what to know it by. */
export interface ConsoleHit {
  id: string;
  /** Two orders can have one page: that of the person who placed both. */
  href: string;
  label: string;
  note: string;
}

/** What the command palette shows for some words (design 7.2), each kind in a group of its own. */
export interface ConsoleFound {
  creators: ConsoleHit[];
  leads: ConsoleHit[];
  /** Whoever is neither: on a launch list, or with an account. */
  others: ConsoleHit[];
  orders: ConsoleHit[];
  batches: ConsoleHit[];
}

/** The most of each kind that one search shows. */
export const HITS = 5;

const ORDER_WORDS: Readonly<Record<OrderStatus, string>> = {
  created: 'Not paid yet, begun',
  paid: 'Paid',
  partially_refunded: 'Partly refunded, paid',
  refunded: 'Refunded, paid',
  disputed: 'Disputed, paid',
  dispute_lost: 'Dispute lost, paid',
  expired: 'Never paid, begun',
  failed: 'Payment failed, begun',
};
const BATCH_WORDS: Readonly<Record<BatchStatus, string>> = {
  draft: 'Draft',
  approved: 'Approved',
  exported: 'Sent to the bank',
  closed: 'Closed',
};

const creatorHit = ({ id, name, handle, code, standing }: CreatorRow): ConsoleHit => ({
  id,
  href: `/console/creators/${id}`,
  label: name,
  note: [`@${handle}`, code, STANDING[standing].label].filter(Boolean).join(' \u00b7 '),
});

const leadHit = ({ id, name, email, status }: LeadRow): ConsoleHit => ({
  id,
  href: `/console/leads/${id}`,
  label: name ?? email,
  note: [name ? email : null, LEAD_STATUS[status].label].filter(Boolean).join(' \u00b7 '),
});

const otherHit = (person: FoundPerson, dates: DateContext): ConsoleHit => ({
  id: person.id,
  href: personPath(person.id),
  label: person.email ?? 'No address left',
  note: `${personKind(person)}, since ${formatDate(person.since, dates)}`,
});

/** An order opens the page of whoever placed it, with its receipt and all that was written since. */
const orderHit = ({ id, buyerId, game, status, at }: OrderHit, dates: DateContext): ConsoleHit => ({
  id,
  href: personPath(buyerId),
  label: game,
  note: `${ORDER_WORDS[status]} on ${formatDate(at, dates)}`,
});

const month = new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const batchHit = (batch: BatchHit): ConsoleHit => ({
  id: batch.id,
  href: `/console/payouts/${batch.month}`,
  label: `Payouts of ${month.format(new Date(`${batch.month}-01`))}`,
  note: BATCH_WORDS[batch.status],
});

/**
 * POST `{ find }`: the creators, leads, other people, orders and payout batches that a founder means
 * by it, a few of each (design 7.2). A POST, so that no address stands in a link, a browser's history or a
 * server's log. It only reads.
 */
export function consoleSearchRoute(
  getDeps: () => ConsoleDeps & { dates: () => Promise<DateContext> } = () => ({
    ...webConsoleDeps(),
    dates: readerDateContext,
  }),
) {
  return (request: Request): Promise<Response> =>
    withConsole<object>(async () => {
      const { sql, dates } = getDeps();
      const body = await parse(request, z.object({ find: plainText(200) }));
      if (!body.ok) return body.response;
      const { find } = body.value;
      const [creators, leads, others, orders, batches, reading] = await Promise.all([
        findCreators(sql, find, HITS),
        findLeads(sql, find, HITS),
        findPeople(sql, find, HITS, { others: true }),
        findOrders(sql, find, HITS),
        findBatches(sql, find, HITS),
        dates(),
      ]);
      const found: ConsoleFound = {
        creators: creators.map(creatorHit),
        leads: leads.map(leadHit),
        others: others.map((person) => otherHit(person, reading)),
        orders: orders.map((order) => orderHit(order, reading)),
        batches: batches.map(batchHit),
      };
      return Response.json(found, { headers: { 'Cache-Control': 'no-store' } });
    }, getDeps)(request, {});
}
