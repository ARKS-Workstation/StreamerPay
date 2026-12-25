import { Button, PrivateText } from '@sp/ui/components';

import { SIGN_OUT_PATH } from '../lib/paths';
import { CHECKOUT_STEPS } from './checkout';
import styles from './checkout.module.css';

/** Step 3 where this site cannot take a payment: who is signed in, and that nothing was charged. */
export function NotOpen({ page, email }: { page: string; email: string | null }) {
  return (
    <section className={styles.step} aria-labelledby="checkout-title" data-checkout-step="closed">
      <p className={`t-eyebrow ${styles.quiet}`}>
        Step {CHECKOUT_STEPS} of {CHECKOUT_STEPS}
      </p>
      <h1 id="checkout-title" className="t-h2">
        We can’t take payments yet
      </h1>
      <p className={`t-body ${styles.quiet}`}>
        You’re signed in as{' '}
        <strong>
          <PrivateText value={email} label="Your email" />
        </strong>
        . Nothing was charged.
      </p>
      <form method="post" action={SIGN_OUT_PATH} className={styles.other}>
        <input type="hidden" name="returnTo" value={page} />
        <Button type="submit" variant="ghost" size="sm">
          Use another email
        </Button>
      </form>
    </section>
  );
}
