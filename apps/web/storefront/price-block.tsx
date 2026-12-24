import type { PriceTaxBehavior } from '@sp/config';
import type { ReactNode } from 'react';

import { PRICE_ID } from '../lib/creator-code';
import styles from './game-page.module.css';
import { Price, type StorePrice } from './price';

/** What the price leaves out or holds already (design 7.2, open item O6). */
export const TAX_NOTE: Record<PriceTaxBehavior, string> = {
  exclusive: 'Plus sales tax or VAT where it applies, calculated at checkout.',
  inclusive: 'Includes VAT where it applies.',
};

/**
 * The price block (design 7.2): the price in `mono-xl`, the creator code, and the tax note. A
 * price the owners have not settled yet (T5) says so. Nothing here ever animates (6.3).
 */
export function PriceBlock({
  price,
  tax,
  provisional,
  children,
}: {
  price: StorePrice;
  tax: PriceTaxBehavior;
  /** The owners may still change it before launch. */
  provisional: boolean;
  /** The creator code, and what to do about it. */
  children?: ReactNode;
}) {
  return (
    <div id={PRICE_ID} className={styles.price} data-price-block="">
      <p>
        <Price price={price} size="t-mono-xl" />
      </p>
      {children}
      <p className={`t-body-sm ${styles.taxNote}`}>
        {provisional ? 'This price can still change before launch. ' : null}
        {TAX_NOTE[tax]}
      </p>
    </div>
  );
}
