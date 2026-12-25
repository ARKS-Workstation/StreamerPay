import { PRICE_TAX_BEHAVIOR, terms as storeTerms, type PriceTaxBehavior } from '@sp/config';
import type { StoreGamePage } from '@sp/db';
import { formatShare } from '@sp/emails';
import type { ReactNode } from 'react';

import chrome from '../chrome/chrome.module.css';
import { assetUrl } from '../lib/assets';
import { PRICE_ID, type HeldCode } from '../lib/creator-code';
import { CodeButton, CodeOff, OWN_CODE, Supporting } from '../storefront/creator-code';
import { Picture } from '../storefront/picture';
import { Price, storePrice, type StorePrice } from '../storefront/price';
import styles from './checkout.module.css';

/** The steps up to the payment (design 7.2): the email, its code, the summary. */
export const CHECKOUT_STEPS = 3;

/** What the price leaves out or holds already (open item O6), for somebody about to pay. */
const TAX_NOTE: Record<PriceTaxBehavior, string> = {
  exclusive: 'Plus sales tax or VAT where it applies. You see the total before you pay.',
  inclusive: 'Includes VAT where it applies.',
};

/** The code a buyer has brought to the checkout, and how. */
type CheckoutCode = Pick<HeldCode, 'code' | 'source' | 'own'>;

/** What somebody is about to pay, and by whose code. */
export interface ToPay {
  price: StorePrice;
  /** The code that applies. */
  code: Omit<CheckoutCode, 'own'> | null;
  /** They brought their own, which does nothing for them (6.2, AT-25). */
  own: boolean;
}

/** The price of a game with the code a buyer has brought; a streamer's own gives nothing off. */
export function priceToPay(
  game: Pick<StoreGamePage, 'listPriceCents'>,
  held: CheckoutCode | null,
): ToPay {
  const code = held && !held.own ? held : null;
  const price = storePrice(game.listPriceCents, code && storeTerms.code_discount_bps);
  return { price, code, own: held?.own ?? false };
}

function WhatItCosts({ price, code, own, removeCode }: ToPay & { removeCode?: ReactNode }) {
  return (
    <>
      <p>
        <Price price={price} size="t-mono-lg" />
      </p>
      {code ? (
        <div className={styles.code}>
          <CodeOff code={code.code} off={formatShare(storeTerms.code_discount_bps)} />
          {removeCode}
        </div>
      ) : null}
      {code?.source === 'link' ? <Supporting code={code.code} /> : null}
      {own ? (
        <p className="t-body-sm" data-code-note="own">
          {OWN_CODE}
        </p>
      ) : null}
      <p className={`t-body-sm ${styles.quiet}`}>{TAX_NOTE[PRICE_TAX_BEHAVIOR]}</p>
    </>
  );
}

/**
 * The checkout around its steps (design 7.3): one step at a time in a 480px column, and the game
 * beside it, or over it where there is no room. No price on it ever moves (6.3).
 */
export function Checkout({
  game,
  toPay,
  removeCode,
  children,
}: {
  game: StoreGamePage;
  /** Null for whoever has the game, and has nothing to pay for. */
  toPay: ToPay | null;
  /** Where "Remove code" is posted and the page it comes back to, at the last step. */
  removeCode?: { action: string; returnTo: string };
  children: ReactNode;
}) {
  return (
    <div
      className={`${chrome.container} ${styles.checkout}`}
      data-game={game.slug}
      data-checkout=""
    >
      <aside className={styles.order} aria-label={toPay ? 'Your order' : 'Your game'}>
        <div className={styles.capsule} aria-hidden="true">
          {game.capsule && assetUrl(game.capsule.file) ? (
            // The name is beside it, so the picture is decoration here (design 11).
            <Picture
              picture={{ ...game.capsule, alt: '' }}
              width={1200}
              height={1600}
              sizes="(min-width: 1024px) 320px, 72px"
              className={styles.capsuleArt}
            />
          ) : (
            <span className={`t-h2 ${styles.capsuleTitle}`}>{game.title}</span>
          )}
        </div>
        <div className={styles.what} id={PRICE_ID}>
          <p className="t-h3">{game.title}</p>
          {toPay ? (
            <WhatItCosts
              {...toPay}
              removeCode={removeCode && <CodeButton {...removeCode}>Remove code</CodeButton>}
            />
          ) : null}
        </div>
      </aside>
      <div>{children}</div>
    </div>
  );
}
