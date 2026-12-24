import { Banner, SignInButton } from '@sp/ui/components';
import type { Metadata } from 'next';

import { JOIN_START_PATH, joinLead, joinProvider, oneParam, referralCode } from '../../../lib/join';
import { signInProblem, signInProblemText } from '../../../lib/sign-in';
import { moneyPitch } from '../../../storefront/pitch';
import styles from './join.module.css';

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

/** A link with a lead token or a referral is someone's own: not for search engines. */
export async function generateMetadata({
  searchParams,
}: {
  searchParams: SearchParams;
}): Promise<Metadata> {
  const query = await searchParams;
  const personal = query.t !== undefined || query.ref !== undefined || query.signin !== undefined;
  return {
    title: 'For streamers · StreamerPay',
    description: moneyPitch(),
    alternates: { canonical: '/join' },
    // The token stays on our side: no referrer leaves for Twitch or Google, while our own form
    // still sends its origin (with no-referrer it would send "null", and the CSRF check needs it).
    referrer: 'same-origin',
    ...(personal ? { robots: { index: false, follow: false } } : {}),
  };
}

/**
 * `/join` (plan 11.2, T31, design 7.3): the pitch in three short lines (design 9.4) and the two
 * platform buttons, Twitch and Google for YouTube creators. Opening the page, even with a lead
 * email's token, records nothing: link scanners open every link. The buttons post to
 * `/join/start`, which records a lead's engagement and starts that platform's sign-in, carrying
 * the token and a referral code (`ref`, kept for M1b.12). A sign-in that did not finish comes
 * back here with `signin` saying why and `with` which platform, shown above the buttons, with the
 * token and code kept.
 */
export default async function JoinPage({ searchParams }: { searchParams: SearchParams }) {
  const query = await searchParams;
  const token = oneParam(query.t);
  // Only a token that reads is carried on, and only a referral code that is one.
  const lead = token && joinLead(token) ? token : null;
  const ref = referralCode(oneParam(query.ref));
  const problem = signInProblem(oneParam(query.signin));
  const tried = joinProvider(oneParam(query.with)) ?? 'twitch';
  const [first, ...rest] = moneyPitch().split(/(?<=\.)\s+/);
  return (
    <div className={styles.column}>
      <section className={styles.pitch} aria-labelledby="join-title">
        <h1 id="join-title" className="t-h1">
          {first}
        </h1>
        {rest.map((line) => (
          <p key={line} className={`t-body-lg ${styles.more}`}>
            {line}
          </p>
        ))}
      </section>
      {problem ? <Banner level="warning" message={signInProblemText(problem, tried)} /> : null}
      <form method="post" action={JOIN_START_PATH} className={styles.buttons}>
        {lead ? <input type="hidden" name="t" value={lead} /> : null}
        {ref ? <input type="hidden" name="ref" value={ref} /> : null}
        <SignInButton provider="twitch" submit={{ name: 'provider', value: 'twitch' }} />
        <SignInButton
          provider="google"
          submit={{ name: 'provider', value: 'google' }}
          caption="For YouTube creators"
        />
      </form>
    </div>
  );
}
