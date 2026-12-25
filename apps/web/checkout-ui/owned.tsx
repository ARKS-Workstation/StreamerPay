import type { StoreGamePage } from '@sp/db';
import { LIBRARY_PATH } from '@sp/domain';
import { ButtonLink } from '@sp/ui/components';

import styles from './checkout.module.css';
import { TheirEmail, UseAnotherEmail, type SignedIn } from '../sign-in-ui/signed-in';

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
