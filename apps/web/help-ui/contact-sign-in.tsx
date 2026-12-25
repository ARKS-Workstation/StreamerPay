import { Banner } from '@sp/ui/components';
import Link from 'next/link';

import { SignInChoices } from '../activate-ui/sign-in-step';
import layout from '../legal-ui/legal.module.css';
import type { EmailSignInStart } from '../lib/email-sign-in';
import { HELP_PATH } from '../lib/help';
import type { JoinProvider } from '../lib/join';
import { LEGAL_PLACES } from '../lib/legal';
import { signInProblemText, type SignInProblem } from '../lib/sign-in';
import { EmailSignIn } from '../sign-in-ui/email-sign-in';
import styles from './help.module.css';

const WHERE_TO = {
  support: {
    title: 'Contact support',
    lead: 'Sign in first. We then know which games are yours, and where to answer.',
  },
  ask: {
    title: 'Ask the assistant',
    lead: 'Sign in first. The assistant can then look up your orders and your games.',
  },
} as const;

/** The support form and the assistant for somebody who is not signed in: who they are comes first. */
export function ContactSignIn({
  to = 'support',
  start,
  problem,
}: {
  to?: keyof typeof WHERE_TO;
  start: EmailSignInStart;
  problem: { what: SignInProblem; provider: JoinProvider } | null;
}) {
  return (
    <div className={layout.page} data-contact="sign-in">
      <p className={`t-body-sm ${styles.back}`}>
        <Link href={HELP_PATH} className="sp-tap">
          All help pages
        </Link>
      </p>
      <div className={styles.signIn}>
        <EmailSignIn
          start={start}
          {...WHERE_TO[to]}
          help="If it’s about an order, the address you bought it with."
          notice={
            problem ? (
              <Banner level="warning" message={signInProblemText(problem.what, problem.provider)} />
            ) : null
          }
        >
          <div className={styles.otherWays}>
            <p className="t-body-sm">Streamer? Sign in the way you signed up.</p>
            <SignInChoices back={to} />
          </div>
          <p className="t-body-sm">
            Can’t sign in? <Link href={LEGAL_PLACES.contact.path}>Write to us by email</Link>.
          </p>
        </EmailSignIn>
      </div>
    </div>
  );
}
