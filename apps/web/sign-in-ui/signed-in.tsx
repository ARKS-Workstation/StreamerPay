import { Button, PrivateText } from '@sp/ui/components';

import { SIGN_OUT_PATH } from '../lib/paths';
import styles from './sign-in.module.css';

/** Somebody who is signed in, on a page that anybody can sign in on with their email. */
export interface SignedIn {
  /** The page's own address. */
  page: string;
  /** Hidden on the screen of a streamer who asked for that. */
  email: string | null;
}

export function TheirEmail({ email }: Pick<SignedIn, 'email'>) {
  return (
    <strong className={styles.address}>
      <PrivateText value={email} label="Your email" />
    </strong>
  );
}

/** For whoever is here with another account: the page starts over with its sign-in. */
export function UseAnotherEmail({ page }: Pick<SignedIn, 'page'>) {
  return (
    <form method="post" action={SIGN_OUT_PATH} className={styles.other}>
      <input type="hidden" name="returnTo" value={page} />
      <Button type="submit" variant="ghost" size="sm">
        Use another email
      </Button>
    </form>
  );
}
