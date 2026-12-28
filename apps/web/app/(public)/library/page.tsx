import { accountEmail, isGone, libraryOf } from '@sp/db';
import { LIBRARY_PATH } from '@sp/domain';
import { Banner } from '@sp/ui/components';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import Link from 'next/link';

import { StreamerSignIn } from '../../../activate-ui/sign-in-step';
import chrome from '../../../chrome/chrome.module.css';
import { SiteLink } from '../../../chrome/site-link';
import { hidePrivate } from '../../../lib/dashboard-viewer';
import { webSql } from '../../../lib/db';
import { emailSignInStart } from '../../../lib/email-sign-in';
import { joinProvider, oneParam } from '../../../lib/join';
import { devicesPath } from '../../../lib/library-paths';
import { privatePageMetadata } from '../../../lib/metadata';
import { CONTACT_PATH } from '../../../lib/paths';
import { readerDateContext, readerTimeZone, systemOf } from '../../../lib/reader';
import { refundStandings } from '../../../lib/refunds';
import { currentSession } from '../../../lib/session';
import { signInProblem, signInProblemText } from '../../../lib/sign-in';
import { LibraryItem } from '../../../library-ui/library-item';
import styles from '../../../library-ui/library.module.css';
import { NoGames } from '../../../library-ui/no-games';
import { EmailSignIn } from '../../../sign-in-ui/email-sign-in';
import { TheirEmail, UseAnotherEmail } from '../../../sign-in-ui/signed-in';

export const metadata: Metadata = privatePageMetadata('Your library');

/**
 * `/library` (plan 6.5, 6.6, 14.1, design 7.3): the games somebody has, bought or free, each with its
 * download, its devices, how to start playing, and the refund of what was paid for. A buyer signs in
 * with the code from an email, and a streamer the way they signed up as well: their free copies are on
 * that account.
 */
export default async function LibraryPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const from = await headers();
  const session = await currentSession(from);
  if (!session) return <SignInFirst query={await searchParams} />;

  const [games, dates, hide, address] = await Promise.all([
    libraryOf(webSql(), session.userId),
    readerDateContext(),
    hidePrivate(),
    accountEmail(webSql(), session.userId),
  ]);
  const refunds = await refundStandings(webSql(), session.userId, games, await readerTimeZone());
  return (
    <div className={`${chrome.container} ${styles.library}`}>
      <h1 className="t-h1">Your library</h1>
      {games.length === 0 ? (
        <NoGames />
      ) : (
        <ul className={styles.list}>
          {games.map((game) => (
            <LibraryItem
              key={game.slug}
              game={game}
              refund={refunds.get(game.order?.id ?? '') ?? null}
              system={systemOf(from)}
              dates={dates}
            />
          ))}
        </ul>
      )}
      <footer className={styles.foot}>
        <div>
          <p className={`t-body ${styles.quiet}`}>
            You’re signed in as <TheirEmail email={hide(address)} />.
          </p>
          <UseAnotherEmail page={LIBRARY_PATH} />
        </div>
        <div>
          {games.some((game) => !isGone(game)) ? (
            <p className="t-body">
              <a href={devicesPath()} className="sp-tap">
                Manage devices
              </a>
            </p>
          ) : null}
          <p className={`t-body ${styles.quiet}`}>
            Something not working? <Link href="/help">Help</Link> has the answers, and you can
            always <SiteLink href={CONTACT_PATH}>write to us</SiteLink>.
          </p>
        </div>
      </footer>
    </div>
  );
}

async function SignInFirst({
  query,
}: {
  query: Readonly<Record<string, string | string[] | undefined>>;
}) {
  const what = signInProblem(oneParam(query.signin));
  const provider = joinProvider(oneParam(query.with)) ?? 'twitch';
  return (
    <div className={`${chrome.container} ${styles.signIn}`}>
      <EmailSignIn
        start={await emailSignInStart(LIBRARY_PATH, query)}
        title="Your library"
        lead="We’ll send a code to sign in to the address you bought your games with."
        notice={
          what ? (
            <Banner inColumn level="warning" message={signInProblemText(what, provider)} />
          ) : null
        }
      >
        <StreamerSignIn back="library" />
      </EmailSignIn>
    </div>
  );
}
