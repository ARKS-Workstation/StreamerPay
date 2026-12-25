import type { StoreGamePage } from '@sp/db';
import { gamePath } from '@sp/domain';
import { Button, ButtonLink, PrivateText } from '@sp/ui/components';

import { SIGN_OUT_PATH } from '../lib/paths';
import { CHECKOUT_STEPS } from './checkout';
import styles from './checkout.module.css';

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
  /** The checkout's own address, and who is at it; null for a visitor. */
  signedIn: { page: string; email: string | null } | null;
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
            You’re signed in as{' '}
            <strong>
              <PrivateText value={signedIn.email} label="Your email" />
            </strong>
            .
          </>
        ) : null}
      </p>
      <div className={styles.actions}>
        <ButtonLink href={gamePath(game.slug)} size="lg">
          Back to {game.title}
        </ButtonLink>
      </div>
      {signedIn ? (
        <form method="post" action={SIGN_OUT_PATH} className={styles.other}>
          <input type="hidden" name="returnTo" value={signedIn.page} />
          <Button type="submit" variant="ghost" size="sm">
            Use another email
          </Button>
        </form>
      ) : null}
    </section>
  );
}
