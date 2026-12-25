import { Button, PrivateText } from '@sp/ui/components';

import { SIGN_OUT_PATH } from '../lib/paths';
import styles from './checkout.module.css';

/** Somebody who is signed in at the checkout. */
export interface AtCheckout {
  /** The checkout's own address. */
  page: string;
  /** Hidden on the screen of a streamer who asked for that. */
  email: string | null;
}

export function TheirEmail({ email }: Pick<AtCheckout, 'email'>) {
  return (
    <strong>
      <PrivateText value={email} label="Your email" />
    </strong>
  );
}

/** For whoever wants to buy with another account: the checkout starts over at its first step. */
export function UseAnotherEmail({ page }: Pick<AtCheckout, 'page'>) {
  return (
    <form method="post" action={SIGN_OUT_PATH} className={styles.other}>
      <input type="hidden" name="returnTo" value={page} />
      <Button type="submit" variant="ghost" size="sm">
        Use another email
      </Button>
    </form>
  );
}
