import { inviterWith, type Inviter } from '@sp/db';
import { readCreatorCode, REF_PARAM } from '@sp/domain';
import { Banner, SignInButton } from '@sp/ui/components';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import Link from 'next/link';

import { ReferredBy } from '../../../join-ui/referred-by';
import { creatorBehind } from '../../../lib/creator';
import { webSql } from '../../../lib/db';
import {
  JOIN_START_PATH,
  joinLead,
  joinPage,
  joinProvider,
  oneParam,
  SIGN_IN_START_PATH,
} from '../../../lib/join';
import { signInProblem, signInProblemText } from '../../../lib/sign-in';
import { signupsOpen } from '../../../lib/signups';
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
 * Who invited the visitor with the link they opened (plan 12.1): nobody when they are a creator
 * already, who cannot be referred (Creator Terms 36.8), or when the inviter's link does not work.
 */
async function whoInvited(code: string): Promise<Inviter | null> {
  const [creator, inviter] = await Promise.all([
    creatorBehind(await headers()),
    inviterWith(webSql(), code),
  ]);
  return creator ? null : inviter;
}

/** The line that says who invited them, which names the form that confirms it. */
const INVITE_ID = 'invited-by';

/**
 * `/join` (plan 11.2, T31, design 7.3): the pitch in three short lines (design 9.4) and the two
 * platform buttons, Twitch and Google for YouTube creators. Opening the page, even with a lead
 * email's token, records nothing: link scanners open every link. The buttons post to
 * `/join/start`, which records a lead's engagement and starts that platform's sign-in, carrying
 * the token. A sign-in that did not finish comes back here with `signin` saying why and `with`
 * which platform, shown above the buttons, with the token and the invite kept.
 *
 * An invite link (`ref`, plan 12.1) has the line over the buttons that says who invited them, and
 * the way to join without. The buttons carry the invite only then: pressing one under that line is
 * how it is confirmed (Creator Terms 36.6), and nothing else remembers it, no cookie either.
 *
 * While sign-ups are closed (M1a.28) there are no buttons, only plain links for a creator who has
 * an account.
 */
export default async function JoinPage({ searchParams }: { searchParams: SearchParams }) {
  const query = await searchParams;
  const token = oneParam(query.t);
  // Only a token that reads is carried on.
  const lead = token && joinLead(token) ? token : null;
  const code = readCreatorCode(oneParam(query.ref));
  const problem = signInProblem(oneParam(query.signin));
  const tried = joinProvider(oneParam(query.with)) ?? 'twitch';
  const open = await signupsOpen();
  const inviter = open && code ? await whoInvited(code) : null;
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
      {problem ? (
        <Banner inColumn level="warning" message={signInProblemText(problem, tried)} />
      ) : null}
      {inviter ? (
        <ReferredBy id={INVITE_ID} name={inviter.name}>
          <p className="t-body-sm">
            Sign in to confirm, or{' '}
            <Link href={joinPage({ token: lead, ref: null })}>join without a referral</Link>.
          </p>
        </ReferredBy>
      ) : null}
      {open ? (
        <form
          method="post"
          action={JOIN_START_PATH}
          className={styles.buttons}
          aria-labelledby={inviter ? INVITE_ID : undefined}
        >
          {lead ? <input type="hidden" name="t" value={lead} /> : null}
          {inviter && code ? <input type="hidden" name={REF_PARAM} value={code} /> : null}
          <SignInButton provider="twitch" submit={{ name: 'provider', value: 'twitch' }} />
          <SignInButton
            provider="google"
            submit={{ name: 'provider', value: 'google' }}
            caption="For YouTube creators"
          />
        </form>
      ) : (
        <section className={styles.closed} data-signups="closed">
          <p className="t-h4">Sign-ups aren’t open right now.</p>
          <p className="t-body">
            Already have a StreamerPay account? Sign in with{' '}
            <a href={SIGN_IN_START_PATH.twitch}>Twitch</a> or{' '}
            <a href={SIGN_IN_START_PATH.google}>Google</a>.
          </p>
        </section>
      )}
    </div>
  );
}
