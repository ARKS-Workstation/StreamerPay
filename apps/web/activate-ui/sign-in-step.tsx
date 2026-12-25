import type { SignInReturn } from '@sp/domain';
import { Banner, SignInButton } from '@sp/ui/components';

import { JOIN_START_PATH, type JoinProvider } from '../lib/join';
import { signInProblemText, type SignInProblem } from '../lib/sign-in';
import styles from './activation.module.css';

/**
 * The two platform buttons, as on `/join`, which bring the person back to the page that asks
 * (`back`). Nobody gets an account from it: it is for those who have one already.
 */
export function SignInChoices({ back = 'activate' }: { back?: SignInReturn }) {
  return (
    <form method="post" action={JOIN_START_PATH} className={styles.buttons}>
      <input type="hidden" name="back" value={back} />
      <SignInButton provider="twitch" submit={{ name: 'provider', value: 'twitch' }} />
      <SignInButton provider="google" submit={{ name: 'provider', value: 'google' }} />
    </form>
  );
}

/** `/activate` for someone who is not signed in: who they are comes first, the code after it. */
export function SignInStep({
  problem,
}: {
  problem: { what: SignInProblem; provider: JoinProvider } | null;
}) {
  return (
    <section className={styles.step} aria-labelledby="activate-title">
      <h1 id="activate-title" className="t-h2">
        Activate your game
      </h1>
      <p className={`t-body ${styles.quiet}`}>
        Sign in with the account that has the game. Then type the code from your game’s screen.
      </p>
      {problem ? (
        <Banner level="warning" message={signInProblemText(problem.what, problem.provider)} />
      ) : null}
      <SignInChoices />
    </section>
  );
}
