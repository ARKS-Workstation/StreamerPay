import { LICENCE_TOKEN_DAYS, MAX_ACTIVE_DEVICES } from '@sp/config';
import type { StoreLinks } from '@sp/domain';
import { Button, ButtonLink } from '@sp/ui/components';

import type { Offer, SaleState } from '../lib/sales';
import styles from './game-page.module.css';

/** Why a game on sale cannot be bought right now (design 7.2 Buy button), and in two words. */
export const NOT_NOW: Record<Exclude<SaleState, 'open'>, { reason: string; short: string }> = {
  paused: {
    reason: 'Sales are paused for a moment. Try again soon.',
    short: 'Sales are paused',
  },
  closed: { reason: 'We can’t take payments yet.', short: 'Not for sale yet' },
};

/** What the game needs, said before anybody pays for it (Buyer Terms 11.5). */
const NEEDS = [
  'Needs an account, which we make when you buy.',
  `Activate it online once per device, on up to ${MAX_ACTIVE_DEVICES} at a time.`,
  `Must go online at least every ${LICENCE_TOKEN_DAYS} days. Reports your playtime.`,
];

interface BuyProps {
  slug: string;
  /** What is paid, before tax: "$26.99". */
  toPay: string;
  offer: Offer;
  links: StoreLinks;
}

/**
 * The Buy button (design 7.2) and what the game needs. Whoever bought the game has it in their
 * library and is not sold it twice (AT-27), and where we ended that copy, the library says so. A free
 * copy says so here and stands in nobody's way. The button has the price in it, so a press only
 * changes its colour: a price never moves (6.3).
 */
export function Buy({ slug, toPay, offer: { state, copy }, links }: BuyProps) {
  if (copy === 'bought' || copy === 'ended') return <InLibrary links={links} />;
  const label = `Buy for ${toPay}`;
  return (
    <div className={styles.buyAction} data-buy={state}>
      {state === 'open' ? (
        <ButtonLink
          variant="primary"
          size="lg"
          href={links.checkout(slug)}
          className={styles.still}
        >
          {label}
        </ButtonLink>
      ) : (
        <Button variant="primary" size="lg" disabledReason={NOT_NOW[state].reason}>
          {label}
        </Button>
      )}
      {copy === 'free' ? (
        <p className="t-body-sm">
          You have a free copy <a href={links.library}>in your library</a>.
        </p>
      ) : null}
      <ul className={`t-body-sm ${styles.needs}`} aria-label="What the game needs">
        {NEEDS.map((need) => (
          <li key={need}>{need}</li>
        ))}
      </ul>
    </div>
  );
}

/** Where the Buy button was, for somebody who has bought the game. */
export function InLibrary({ links }: { links: StoreLinks }) {
  return (
    <div className={styles.buyAction} data-buy="owned">
      <ButtonLink size="lg" href={links.library}>
        In your library
      </ButtonLink>
    </div>
  );
}

/** The same button beside the price, in the bar on a phone. */
export function BuyInBar({ slug, offer: { state }, links }: Omit<BuyProps, 'toPay'>) {
  return state === 'open' ? (
    <ButtonLink variant="primary" href={links.checkout(slug)} className={styles.still}>
      Buy
    </ButtonLink>
  ) : (
    <p className="t-body-sm">{NOT_NOW[state].short}</p>
  );
}
