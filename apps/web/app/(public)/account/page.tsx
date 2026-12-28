import { LICENCE_TOKEN_DAYS } from '@sp/config';
import { accountEmail, closingChoice } from '@sp/db';
import { ACCOUNT_PATH } from '@sp/domain';
import { Banner, Button, ButtonLink, PrivateText, ToastProvider } from '@sp/ui/components';
import { MOTION_COOKIE, motionFromCookie } from '@sp/ui/motion-setting';
import { THEME_COOKIE, themeFromCookie } from '@sp/ui/theme';
import { cookies, headers } from 'next/headers';
import Link from 'next/link';

import styles from '../../../account-ui/account.module.css';
import { DeleteAccount } from '../../../account-ui/delete-account';
import { StreamerSignIn } from '../../../activate-ui/sign-in-step';
import chrome from '../../../chrome/chrome.module.css';
import { DisplaySettings } from '../../../dashboard-ui/display-settings';
import { CLOSE_ACCOUNT_ID } from '../../../dashboard-ui/places';
import { Part } from '../../../dashboard-ui/settings-part';
import settings from '../../../dashboard-ui/settings.module.css';
import { creatorBehind, hasDashboard } from '../../../lib/creator';
import { hidePrivate } from '../../../lib/dashboard-viewer';
import { webSql } from '../../../lib/db';
import { emailSignInStart } from '../../../lib/email-sign-in';
import { helpPath } from '../../../lib/help';
import { joinProvider, oneParam } from '../../../lib/join';
import { LEGAL_PLACES } from '../../../lib/legal';
import { privatePageMetadata } from '../../../lib/metadata';
import { CONTACT_PATH, SIGN_OUT_PATH } from '../../../lib/paths';
import { currentSession } from '../../../lib/session';
import { signInProblem, signInProblemText } from '../../../lib/sign-in';
import { EVERYWHERE } from '../../../lib/sign-out';
import { EmailSignIn } from '../../../sign-in-ui/email-sign-in';

export const metadata = privatePageMetadata('Your account');

type Query = Readonly<Record<string, string | string[] | undefined>>;

/**
 * `/account` (plan 14.1, design 7.3 Buyer account): the address somebody signs in with, how the site
 * looks and moves for them, their data as a file, signing out, and deleting the account. Whoever has
 * an account has this page. A streamer deletes theirs in the dashboard, where they read what becomes
 * of their code and their money.
 */
export default async function AccountPage({ searchParams }: { searchParams: Promise<Query> }) {
  const from = await headers();
  const session = await currentSession(from);
  if (!session) return <SignInFirst query={await searchParams} />;

  const sql = webSql();
  const [address, creator, closing, hide, cookieStore] = await Promise.all([
    accountEmail(sql, session.userId),
    creatorBehind(from),
    closingChoice(sql, session.userId, new Date()),
    hidePrivate(),
    cookies(),
  ]);
  const streams = creator !== null && hasDashboard(creator);
  return (
    <ToastProvider>
      <div className={`${chrome.container} ${styles.account}`} data-account="">
        <h1 className="t-h1">Your account</h1>
        <div className={settings.list}>
          <Part id="email" title="Email">
            <p className="t-body">
              You sign in with{' '}
              <strong className={settings.address}>
                <PrivateText value={hide(address)} label="Your email" />
              </strong>
              , and that’s where your receipts go.
            </p>
            <p className={`t-body-sm ${settings.quiet}`}>
              Need another address? <Link href={CONTACT_PATH}>Write to us</Link>, if you can before
              you lose this one.
            </p>
          </Part>
          <Part id="display" title="Display">
            <DisplaySettings
              theme={themeFromCookie(cookieStore.get(THEME_COOKIE)?.value)}
              motion={motionFromCookie(cookieStore.get(MOTION_COOKIE)?.value)}
            />
            <p className={`t-body-sm ${settings.quiet}`}>
              For this browser. Saved in a cookie for 1 year.
            </p>
          </Part>
          <Part id="your-data" title="Your data">
            <p className="t-body">
              Your account, orders, games, devices and messages with support, in one JSON file.
            </p>
            <ButtonLink href={`${ACCOUNT_PATH}/export`}>Export my data</ButtonLink>
            <p className={`t-body-sm ${settings.quiet}`}>
              Fraud checks aren’t in it. <Link href={LEGAL_PLACES.contact.path}>Write to us</Link>{' '}
              if you want those too.
              {streams
                ? ' What you do as a streamer has a file of its own, in your dashboard.'
                : ''}
            </p>
          </Part>
          <Part id="sign-out" title="Sign out">
            <form method="post" action={SIGN_OUT_PATH} className={settings.signOut}>
              <Button type="submit">Sign out</Button>
              <Button type="submit" variant="ghost" name={EVERYWHERE} value="on">
                Sign out everywhere
              </Button>
            </form>
            <p className={`t-body-sm ${settings.quiet}`}>
              Everywhere means every browser and device. Use it when you’ve lost one.
            </p>
          </Part>
          <Part id={CLOSE_ACCOUNT_ID} title="Delete your account" danger>
            {streams ? (
              <>
                <p className="t-body">
                  You stream with us too. In your dashboard’s Settings you can delete your account,
                  or close the creator side of it and keep your games.
                </p>
                <ButtonLink href={`/dashboard/settings#${CLOSE_ACCOUNT_ID}`}>
                  Open your settings
                </ButtonLink>
              </>
            ) : closing.account ? (
              <>
                <p className="t-body">
                  Your library closes, and you can’t get your games back, even with the same
                  address. A computer that’s already activated can play on until its offline time is
                  over, {LICENCE_TOKEN_DAYS} days at most.
                </p>
                <p className="t-body">
                  If you may want a <Link href={helpPath('refunds')}>refund</Link>, ask for it
                  first. Deleting your account doesn’t ask for one.
                </p>
                <DeleteAccount titles={closing.titles} waits={closing.waits} />
              </>
            ) : (
              <p className="t-body">
                You’re a founder, so your account stays: the console opens with it.
              </p>
            )}
          </Part>
        </div>
      </div>
    </ToastProvider>
  );
}

async function SignInFirst({ query }: { query: Query }) {
  const what = signInProblem(oneParam(query.signin));
  const provider = joinProvider(oneParam(query.with)) ?? 'twitch';
  return (
    <div className={`${chrome.container} ${styles.signIn}`} data-account="sign-in">
      <EmailSignIn
        start={await emailSignInStart(ACCOUNT_PATH, query)}
        title="Your account"
        lead="We’ll send a code to sign in to the address you bought your games with."
        notice={
          what ? (
            <Banner inColumn level="warning" message={signInProblemText(what, provider)} />
          ) : null
        }
      >
        <StreamerSignIn back="account" />
      </EmailSignIn>
    </div>
  );
}
