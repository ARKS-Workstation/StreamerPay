import { PRICE_TAX_BEHAVIOR, terms as storeTerms, type PriceTaxBehavior } from '@sp/config';
import type { StoreGamePage } from '@sp/db';
import { formatShare } from '@sp/emails';
import type { ReactNode } from 'react';

import chrome from '../chrome/chrome.module.css';
import { assetUrl } from '../lib/assets';
import { CodeOff } from '../storefront/creator-code';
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

/** What is being bought: the capsule, the name, and the price with the code that applies. */
function Order({ game, code }: { game: StoreGamePage; code: string | null }) {
  const price = storePrice(
    game.listPriceCents,
    code === null ? null : storeTerms.code_discount_bps,
  );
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
        {code === null ? null : (
          <CodeOff code={code} off={formatShare(storeTerms.code_discount_bps)} />
        )}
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
  /** The creator code that applies. */
  code: string | null;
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
