import { discountedPrice } from '@sp/ledger';
import { formatMoney } from '@sp/ui/format';

import styles from './price.module.css';

/** A price as a page shows it. */
export interface ShownPrice {
  /** What is paid, before tax: "$26.99". */
  toPay: string;
  /** The list price, when a code makes it another: "$29.99". */
  list: string | null;
}

/** What a game costs a buyer (plan 5.2 step 2): the list price, or less with a creator code (T9). */
export interface StorePrice extends ShownPrice {
  /** What is paid, in cents. */
  cents: bigint;
}

/** The price of a game for a buyer whose code gives `codeDiscountBps`; null without a code. */
export function storePrice(listPriceCents: bigint, codeDiscountBps: number | null): StorePrice {
  const list = formatMoney(listPriceCents);
  if (codeDiscountBps === null) return { toPay: list, cents: listPriceCents, list: null };
  const cents = discountedPrice(listPriceCents, BigInt(codeDiscountBps));
  return { toPay: formatMoney(cents), cents, list };
}

/**
 * A price as the store writes it (design 7.2): with a code the list price comes first, struck
 * through in text-3, then what is paid. The words between them are for screen readers, which
 * rarely say that a figure is struck through. It never animates (6.3).
 */
export function Price({
  price,
  size,
}: {
  price: ShownPrice;
  size: 't-mono-xl' | 't-mono-lg' | 't-mono';
}) {
  return (
    <span className={styles.price}>
      {price.list === null ? null : (
        <span className={`t-mono ${styles.list}`} data-list-price="">
          <span className="sp-visually-hidden">List price </span>
          <s>{price.list}</s>
          <span className="sp-visually-hidden">, with the code </span>
        </span>
      )}
      <span className={size} data-price="">
        {price.toPay}
      </span>
    </span>
  );
}
