import { JOIN_PATH } from '@sp/domain';
import { Button, ButtonLink } from '@sp/ui/components';
import type { ReactNode } from 'react';

import { SIGN_OUT_PATH } from '../lib/paths';
import styles from './step-foot.module.css';

/** The line under a sign-up step: a way out of it that is not the step itself. */
function StepFoot({ text, children }: { text: string; children: ReactNode }) {
  return (
    <div className={styles.foot} data-step-foot="">
      <p className="t-body-sm">{text}</p>
      {children}
    </div>
  );
}

/** For someone who signed in with the wrong Twitch or Google account: out, and back to `/join`. */
export function WrongAccount() {
  return (
    <StepFoot text="Wrong account?">
      <form method="post" action={SIGN_OUT_PATH}>
        <input type="hidden" name="returnTo" value={JOIN_PATH} />
        <Button type="submit" variant="ghost" size="sm">
          Sign out
        </Button>
      </form>
    </StepFoot>
  );
}

/** For a creator who has their code already: the channel check can wait, and `next` is where they were going. */
export function CheckLater({ next }: { next: string }) {
  return (
    <StepFoot text="You can also do this later, in Settings.">
      <ButtonLink href={next} variant="ghost" size="sm">
        Not now
      </ButtonLink>
    </StepFoot>
  );
}
