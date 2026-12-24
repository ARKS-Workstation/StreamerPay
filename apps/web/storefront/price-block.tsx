import type { PriceTaxBehavior } from '@sp/config';

import styles from './game-page.module.css';

/** What the price leaves out or holds already (design 7.2, open item O6). */
export const TAX_NOTE: Record<PriceTaxBehavior, string> = {
  exclusive: 'Plus sales tax or VAT where it applies, calculated at checkout.',
  inclusive: 'Includes VAT where it applies.',
};

/**
 * The price block (design 7.2): the price in `mono-xl` and the tax note. A price the owners have
 * not settled yet (T5) says so. Nothing here ever animates (6.3).
 */
export function PriceBlock({
  price,
  tax,
  provisional,
}: {
  /** The price to pay, formatted ("$29.99"). */
  price: string;
  tax: PriceTaxBehavior;
  /** The owners may still change it before launch. */
  provisional: boolean;
}) {
  return (
    <div className={styles.price} data-price-block="">
      <p className={`t-mono-xl ${styles.amount}`} data-price="">
        {price}
      </p>
      <p className={`t-body-sm ${styles.taxNote}`}>
        {provisional ? 'This price can still change before launch. ' : null}
        {TAX_NOTE[tax]}
      </p>
    </div>
  );
}
