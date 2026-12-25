import type { BoughtCopy, LibraryBuild, StoreGamePage } from '@sp/db';
import { checkoutPath, LIBRARY_PATH } from '@sp/domain';
import { ButtonLink } from '@sp/ui/components';

import { ActivationSteps } from '../library-ui/activation-steps';
import { Download } from '../library-ui/download';
import { TheirEmail } from '../sign-in-ui/signed-in';
import styles from './checkout.module.css';

type Game = Pick<StoreGamePage, 'slug' | 'title'>;

/** What is said when there is nothing to show for the payment (design 9.3). */
const NOT_PAID = {
  expired: { what: 'Checkout timed out.', next: 'Nothing was charged.', button: 'Start again' },
  failed: {
    what: 'Your payment didn’t go through.',
    next: 'Nothing was charged. Try another card.',
    button: 'Try again',
  },
} as const;

/** The order came to nothing: what happened, that no money moved, and the way back (design 11). */
export function NotPaid({ state, game }: { state: keyof typeof NOT_PAID; game: Game }) {
  const { what, next, button } = NOT_PAID[state];
  return (
    <section className={styles.step} aria-labelledby="checkout-title" data-checkout-step={state}>
      <h1 id="checkout-title" className="t-h2">
        {what}
      </h1>
      <p className={`t-body ${styles.quiet}`}>{next}</p>
      <div className={styles.actions}>
        <ButtonLink variant="primary" size="lg" href={checkoutPath(game.slug)}>
          {button}
        </ButtonLink>
      </div>
    </section>
  );
}

/**
 * The game is theirs (design 7.2 Order status): the download, how to start playing, and the library
 * for later.
 */
export function Theirs({
  game,
  copy,
  email,
  system,
}: {
  game: Game;
  copy: BoughtCopy;
  /** Where the receipt goes. */
  email: string | null;
  /** The system this browser runs on. */
  system: LibraryBuild['platform'];
}) {
  const [build, ...others] = copy.builds;
  return (
    <section className={styles.step} aria-labelledby="checkout-title" data-checkout-step="paid">
      <h1 id="checkout-title" className="t-h2">
        It’s yours.
      </h1>
      <p className={`t-body ${styles.quiet}`}>
        {game.title} is in your library. Your receipt goes to <TheirEmail email={email} />.
      </p>
      {build ? (
        <Download
          licence={copy.licenceId}
          builds={[build, ...others]}
          first={system}
          endsWithdrawal={copy.endsWithdrawal}
        />
      ) : (
        <p className="t-body">
          There’s nothing to download yet. The game will be in your library as soon as there is.
        </p>
      )}
      <section className={styles.next} aria-labelledby="play-title">
        <h2 id="play-title" className="t-h3">
          Start playing
        </h2>
        <ActivationSteps />
      </section>
      <div className={styles.actions}>
        <ButtonLink size="lg" href={LIBRARY_PATH}>
          Go to your library
        </ButtonLink>
      </div>
    </section>
  );
}
