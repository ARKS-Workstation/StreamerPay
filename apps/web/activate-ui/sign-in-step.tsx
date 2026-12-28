import type { SignInReturn } from '@sp/domain';
import { Banner, SignInButton } from '@sp/ui/components';

import type { EmailSignInStart } from '../lib/email-sign-in';
import { JOIN_START_PATH, type JoinProvider } from '../lib/join';
import { signInProblemText, type SignInProblem } from '../lib/sign-in';
import { EmailSignIn } from '../sign-in-ui/email-sign-in';
import styles from './activation.module.css';
import { SIGN_IN_FOR_GAME } from './words';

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

/** For a streamer, whose free copies are on the account they signed up with. */
export function StreamerSignIn({ back = 'activate' }: { back?: SignInReturn }) {
  return (
    <div className={styles.streamers}>
      <p className={`t-body-sm ${styles.quiet}`}>Streamer? Sign in the way you signed up.</p>
      <SignInChoices back={back} />
    </div>
  );
}

/** `/activate` for someone who is not signed in: who they are comes first, the code after it. */
export function SignInStep({
  start,
  problem,
}: {
  start: EmailSignInStart;
  problem: { what: SignInProblem; provider: JoinProvider } | null;
}) {
  return (
    <EmailSignIn
      start={start}
      title="Activate your game"
      {...SIGN_IN_FOR_GAME}
      notice={
        problem ? (
          <Banner
            inColumn
            level="warning"
            message={signInProblemText(problem.what, problem.provider)}
          />
        ) : null
      }
    >
      <StreamerSignIn />
    </EmailSignIn>
  );
}
