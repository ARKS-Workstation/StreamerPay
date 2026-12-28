import type { CreatorSale } from '@sp/db';
import { noticeDay, salesCreditedNotice, salesTakenBackNotice, type NamedSales } from '@sp/emails';
import type { CreditedSale } from '@sp/emails/sale-names';
import { formatMoney, type DateContext } from '@sp/ui/format';

import type { NoticeView } from '../chrome/notice-words';
import { NO_SALE_WORDS, TAKEN_FOR, type TakenFor } from '../chrome/sale-copy';
import { consoleMoment } from './leads';

/** A streamer's sales as the console lists them, ready for the browser. */

export interface SaleRow extends CreditedSale {
  id: string;
  /** When it was paid, for the founder who reads it. */
  paid: string;
  gets: string;
  /** What to know about it, in a few words; a dash when nothing stands out. */
  signs: string;
}

const others = (what: string, count: number) =>
  count === 0 ? [] : [`${what} as ${count} other${count === 1 ? '' : 's'}`];

/** What stands out about a sale: why it counts for nobody, and what could make it look odd. */
function signsOf(sale: CreatorSale): string {
  const { attribution, reasons, codeSource, sameCard, sameDevice } = sale;
  const words = reasons.map((reason) => NO_SALE_WORDS[reason]);
  const said = [
    ...(attribution === 'self_purchase' ? [`Own purchase: ${words.join(', ')}`] : []),
    ...(attribution === 'fraud' ? [`Fraud: ${words.join(', ')}`] : []),
    ...(sale.held ? ['On hold'] : []),
    ...(sale.stolen ? ['Card reported stolen'] : sale.risky ? ['Higher risk, says Stripe'] : []),
    ...(sale.disputed ? ['Disputed'] : []),
    ...(sale.refunded ? ['Refunded'] : []),
    ...(codeSource === 'typed' ? ['Code typed in'] : []),
    ...others('Same card', sameCard),
    ...others('Same device', sameDevice),
  ];
  return said.join(' · ') || '—';
}

export function saleRow(sale: CreatorSale, dates: DateContext): SaleRow {
  const { id, game, paidAt, cents, back } = sale;
  return {
    ...{ id, game, day: noticeDay(paidAt), at: paidAt.getTime(), back },
    paid: consoleMoment(dates)(paidAt),
    gets: formatMoney(cents),
    signs: signsOf(sale),
  };
}

/**
 * Where the sales go in a notice that is not about any yet: `whichSales` and `whatTheyPay` say it in the
 * browser.
 */
export const SALES_SLOT = { which: '[[which]]', count: '[[count]]', pays: '[[pays]]' };

/** One sale, or several. */
export interface SaleNotice {
  one: NoticeView;
  several: NoticeView;
}

export interface SaleNotices {
  credited: SaleNotice;
  takenBack: Record<TakenFor, SaleNotice>;
}

/** What the streamer reads of each decision, as the change writes it, with slots for the sales. */
export function saleNotices(origin: string): SaleNotices {
  const both = (of: (sales: NamedSales) => NoticeView): SaleNotice => {
    const view = (count: NamedSales['count']) => {
      const { subject, body } = of({ ...SALES_SLOT, count });
      return { subject, body };
    };
    return { one: view(1), several: view(SALES_SLOT.count) };
  };
  return {
    credited: both(salesCreditedNotice),
    takenBack: Object.fromEntries(
      TAKEN_FOR.map(({ value: why }) => [
        why,
        both((sales) => salesTakenBackNotice({ ...sales, why, origin })),
      ]),
    ) as SaleNotices['takenBack'],
  };
}
