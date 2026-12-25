import type { StoreGamePage } from '@sp/db';
import { gamePath } from '@sp/domain';
import { ButtonLink } from '@sp/ui/components';

import { CHECKOUT_STEPS } from './checkout';
import styles from './checkout.module.css';
import { TheirEmail, UseAnotherEmail, type SignedIn } from '../sign-in-ui/signed-in';

/**
 * What stands in the place of the steps while nobody can pay: why, that nothing was charged, and
 * who is signed in. A founder has paused the sales of this game (14.2), or this site cannot take a
 * payment at all.
 */
export function NotOpen({
  paused,
  game,
  signedIn,
}: {
  paused: boolean;
  game: Pick<StoreGamePage, 'slug' | 'title'>;
  /** Null for a visitor. */
  signedIn: SignedIn | null;
}) {
  return (
    <section
      className={styles.step}
      aria-labelledby="checkout-title"
      data-checkout-step={paused ? 'paused' : 'closed'}
    >
      {signedIn ? (
        <p className={`t-eyebrow ${styles.quiet}`}>
          Step {CHECKOUT_STEPS} of {CHECKOUT_STEPS}
        </p>
      ) : null}
      <h1 id="checkout-title" className="t-h2">
        {paused ? 'Sales are paused for a moment' : 'We can’t take payments yet'}
      </h1>
      <p className={`t-body ${styles.quiet}`}>
        Nothing was charged.{paused ? ' Try again soon.' : null}
        {signedIn ? (
          <>
            {' '}
            You’re signed in as <TheirEmail email={signedIn.email} />.
          </>
        ) : null}
      </p>
      <div className={styles.actions}>
        <ButtonLink href={gamePath(game.slug)} size="lg">
          Back to {game.title}
        </ButtonLink>
      </div>
      {signedIn ? <UseAnotherEmail page={signedIn.page} /> : null}
    </section>
  );
}
