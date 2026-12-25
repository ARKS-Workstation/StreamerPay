import type { StoreGamePage } from '@sp/db';
import { LIBRARY_PATH } from '@sp/domain';
import { ButtonLink } from '@sp/ui/components';

import { CONTACT_PATH } from '../lib/paths';
import { TheirEmail, UseAnotherEmail, type SignedIn } from '../sign-in-ui/signed-in';
import styles from './checkout.module.css';

/**
 * What stands in the place of the steps for somebody who has bought the game: an account has one
 * copy of it (plan 6.1 step 3, AT-27), and theirs is in their library.
 */
export function Owned({ game, at }: { game: Pick<StoreGamePage, 'title'>; at: SignedIn }) {
  return (
    <section className={styles.step} aria-labelledby="checkout-title" data-checkout-step="owned">
      <h1 id="checkout-title" className="t-h2">
        You already have {game.title}
      </h1>
      <p className={`t-body ${styles.quiet}`}>
        It’s in your library, as <TheirEmail email={at.email} />. Nothing was charged.
      </p>
      <div className={styles.actions}>
        <ButtonLink variant="primary" size="lg" href={LIBRARY_PATH}>
          Go to your library
        </ButtonLink>
      </div>
      <UseAnotherEmail page={at.page} />
    </section>
  );
}

/**
 * What stands there for somebody whose copy we ended (Game Licence 14): its order stands for as long
 * as we have their money, so another payment would only come back to them. A person can help.
 */
export function Ended({ game, at }: { game: Pick<StoreGamePage, 'title'>; at: SignedIn }) {
  return (
    <section className={styles.step} aria-labelledby="checkout-title" data-checkout-step="ended">
      <h1 id="checkout-title" className="t-h2">
        Your copy of {game.title} has ended
      </h1>
      <p className={`t-body ${styles.quiet}`}>
        Our email to <TheirEmail email={at.email} /> says why. You can’t buy the game again on this
        account, and nothing was charged. If you want it back, or think we’re wrong, write to us.
      </p>
      <div className={styles.actions}>
        <ButtonLink variant="primary" size="lg" href={CONTACT_PATH}>
          Write to us
        </ButtonLink>
      </div>
    </section>
  );
}
