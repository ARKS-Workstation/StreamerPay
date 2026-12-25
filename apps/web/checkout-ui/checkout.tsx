import { PRICE_TAX_BEHAVIOR, terms as storeTerms, type PriceTaxBehavior } from '@sp/config';
import type { StoreGamePage } from '@sp/db';
import { formatShare } from '@sp/emails';
import type { ReactNode } from 'react';

import chrome from '../chrome/chrome.module.css';
import { assetUrl } from '../lib/assets';
import type { HeldCode } from '../lib/creator-code';
import { CodeOff, OWN_CODE, Supporting } from '../storefront/creator-code';
import { Picture } from '../storefront/picture';
import { Price, storePrice } from '../storefront/price';
import styles from './checkout.module.css';

/** The steps up to the payment (design 7.2): the email, its code, the summary. */
export const CHECKOUT_STEPS = 3;

/** What the price leaves out or holds already (open item O6), for somebody about to pay. */
const TAX_NOTE: Record<PriceTaxBehavior, string> = {
  exclusive: 'Plus sales tax or VAT where it applies. You see the total before you pay.',
  inclusive: 'Includes VAT where it applies.',
};

/** The code a buyer has brought to the checkout, and how. */
export type CheckoutCode = Pick<HeldCode, 'code' | 'source' | 'own'>;

/**
 * What is being bought: the capsule, the name, and the price with the code that applies. A
 * streamer who has brought their own pays the full price, and reads why (6.2, AT-25).
 */
function Order({ game, code }: { game: StoreGamePage; code: CheckoutCode | null }) {
  const applied = code && !code.own ? code : null;
  const price = storePrice(game.listPriceCents, applied && storeTerms.code_discount_bps);
  return (
    <aside className={styles.order} aria-label="Your order">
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
      <div className={styles.what}>
        <p className="t-h3">{game.title}</p>
        <p>
          <Price price={price} size="t-mono-lg" />
        </p>
        {applied ? (
          <CodeOff code={applied.code} off={formatShare(storeTerms.code_discount_bps)} />
        ) : null}
        {applied?.source === 'link' ? <Supporting code={applied.code} /> : null}
        {code?.own ? (
          <p className="t-body-sm" data-code-note="own">
            {OWN_CODE}
          </p>
        ) : null}
        <p className={`t-body-sm ${styles.quiet}`}>{TAX_NOTE[PRICE_TAX_BEHAVIOR]}</p>
      </div>
    </aside>
  );
}

/**
 * The checkout up to the payment (design 7.3): one step at a time in a 480px column, and what is
 * being bought beside it, or over it where there is no room. No price on it ever moves (6.3).
 */
export function Checkout({
  game,
  code,
  children,
}: {
  game: StoreGamePage;
  code: CheckoutCode | null;
  children: ReactNode;
}) {
  return (
    <div
      className={`${chrome.container} ${styles.checkout}`}
      data-game={game.slug}
      data-checkout=""
    >
      <Order game={game} code={code} />
      <div>{children}</div>
    </div>
  );
}
