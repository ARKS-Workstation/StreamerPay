import {
  canReplaceAddress,
  closingChoice,
  creatorChannels,
  creatorMail,
  hasNotices,
  lastAgreed,
  payoutDetails,
  type CreatorChannel,
} from '@sp/db';
import {
  channelPageUrl,
  EMAIL_PAUSE_DAYS,
  NEW_ADDRESS_PATH,
  NOTICES_PATH,
  PAYOUT_DETAILS_PATH,
  shownChannelName,
  switchIsOn,
  type PreferenceCategory,
} from '@sp/domain';
import { Button, ButtonLink, Icon, Keycap, PrivateText } from '@sp/ui/components';
import { formatDate } from '@sp/ui/format';
import { MOTION_COOKIE, motionFromCookie } from '@sp/ui/motion-setting';
import { THEME_COOKIE, themeFromCookie } from '@sp/ui/theme';
import { ArrowUpRight } from 'lucide-react';
import { cookies } from 'next/headers';
import Link from 'next/link';
import type { ReactNode } from 'react';

import { CloseAccount } from '../../../dashboard-ui/close-account';
import pageStyles from '../../../dashboard-ui/dashboard.module.css';
import { DisplaySettings } from '../../../dashboard-ui/display-settings';
import { PauseEmails } from '../../../dashboard-ui/pause-emails';
import { PayoutDetailsSummary } from '../../../dashboard-ui/payout-details-summary';
import { CLOSE_ACCOUNT_ID, SHORTCUTS_ID } from '../../../dashboard-ui/places';
import { SafeSetting } from '../../../dashboard-ui/safe-setting';
import { SettingSwitch } from '../../../dashboard-ui/setting-switch';
import styles from '../../../dashboard-ui/settings.module.css';
import { UnlessSafe } from '../../../dashboard-ui/unless-safe';
import { creatorTermsVersion } from '../../../lib/creator-terms';
import { dashboardCreator, dashboardFrame, hidePrivate } from '../../../lib/dashboard-viewer';
import { webSql } from '../../../lib/db';
import { EMAIL_SWITCHES } from '../../../lib/email-switches';
import { CHANNEL_CHECK_PATH, SIGN_IN_START_PATH, TERMS_PATH } from '../../../lib/join';
import { LEGAL_PLACES } from '../../../lib/legal';
import { privatePageMetadata } from '../../../lib/metadata';
import { SIGN_OUT_PATH } from '../../../lib/paths';
import { readerDateContext } from '../../../lib/reader';
import { webSealing } from '../../../lib/sealing';
import { EVERYWHERE } from '../../../lib/sign-out';

export const metadata = privatePageMetadata('Settings');

/** The kinds of email a creator can turn off, those about their own streams first. */
const MAIL: readonly PreferenceCategory[] = ['nudges', 'recaps', 'lead_mail'];

function Part({
  id,
  title,
  danger = false,
  children,
}: {
  id: string;
  title: string;
  /** What is done here cannot be undone (design 7.3). */
  danger?: boolean;
  children: ReactNode;
}) {
  return (
    <section
      id={id}
      className={danger ? `${styles.part} ${styles.danger}` : styles.part}
      aria-labelledby={`${id}-title`}
    >
      <h2 id={`${id}-title`} className="t-h4">
        {title}
      </h2>
      <div className={styles.controls}>{children}</div>
    </section>
  );
}

/** A channel they have proved, by its name, with the way to its page. */
function Channel({ channel }: { channel: CreatorChannel }) {
  const url = channelPageUrl(channel);
  const name = channel.login ?? shownChannelName(channel.displayName);
  const content = (
    <>
      {channel.platform === 'twitch' ? 'Twitch' : 'YouTube'}
      {name ? (
        <>
          : <bdi>{name}</bdi>
        </>
      ) : null}
    </>
  );
  return (
    <li>
      {url ? (
        <a href={url} className={`t-body ${styles.channel}`}>
          {content}
          <Icon icon={ArrowUpRight} size={16} />
        </a>
      ) : (
        <span className="t-body">{content}</span>
      )}
    </li>
  );
}

/**
 * Dashboard Settings (plan 9.4, T32; design 7.3, 8.1, 8.2): how the site looks and moves, the
 * keyboard, streamer-safe mode, their channels, our emails and their pause, the bank account they are
 * paid to once they have earned something (7.4), our notices, the terms, their data, signing out, and
 * closing the account.
 */
export default async function SettingsPage() {
  const creator = await dashboardCreator();
  const now = new Date();
  const [{ settings }, hide, channels, mail, payout, told, agreed, closing, reader, cookieStore] =
    await Promise.all([
      dashboardFrame(),
      hidePrivate(),
      creatorChannels(webSql(), creator.creatorId),
      creatorMail(webSql(), creator.creatorId, now),
      payoutDetails(webSql(), webSealing(), creator.creatorId, now),
      hasNotices(webSql(), creator.creatorId),
      lastAgreed(webSql(), creator.userId, 'creator'),
      closingChoice(webSql(), creator.userId, now),
      readerDateContext(),
      cookies(),
    ]);
  const stopped = mail.suppression !== null && mail.suppression !== 'unsubscribe';
  const onPlatform = (platform: CreatorChannel['platform']) =>
    channels.some((channel) => channel.platform === platform);
  const address = (
    <span className={styles.address}>
      <PrivateText value={hide(mail.email)} label="Your email" />
    </span>
  );
  return (
    <div className={pageStyles.page}>
      <h1 className="t-h2">Settings</h1>
      <div className={styles.list}>
        <Part id="display" title="Display">
          <DisplaySettings
            theme={themeFromCookie(cookieStore.get(THEME_COOKIE)?.value)}
            motion={motionFromCookie(cookieStore.get(MOTION_COOKIE)?.value)}
          />
          <p className={`t-body-sm ${styles.quiet}`}>
            For this browser. Saved in a cookie for 1 year.
          </p>
        </Part>
        <Part id={SHORTCUTS_ID} title="Keyboard">
          <SettingSwitch
            setting="shortcuts"
            on={settings.shortcuts}
            label="Keyboard shortcuts"
            note={
              settings.shortcuts ? (
                <>
                  Press <Keycap>?</Keycap> on any dashboard page to see them.
                </>
              ) : (
                'Off: no key does anything on its own.'
              )
            }
          />
        </Part>
        <Part id="streamer-safe" title="On stream">
          <SafeSetting />
          <SettingSwitch
            setting="streamerSafeAuto"
            on={settings.streamerSafeAuto}
            label="Turn it on when I go live"
            note="It stays on until you turn it off."
          />
        </Part>
        <Part id="channels" title="Channels">
          {channels.length > 0 ? (
            <ul className={styles.channels} data-channels="">
              {channels.map((channel) => (
                <Channel key={channel.platformChannelId} channel={channel} />
              ))}
            </ul>
          ) : null}
          {onPlatform('youtube') ? null : (
            <>
              <p className="t-body">
                On YouTube too? Connect your channel, and we see when you go live or post there.
              </p>
              <ButtonLink href={CHANNEL_CHECK_PATH}>Connect your YouTube channel</ButtonLink>
            </>
          )}
          {onPlatform('twitch') ? null : (
            <p className="t-body">
              On Twitch too? <a href={SIGN_IN_START_PATH.twitch}>Sign in with Twitch</a> once. If
              your email address there is the same as here, that channel joins this account.
            </p>
          )}
        </Part>
        <Part id="emails" title="Emails">
          {stopped ? (
            <>
              <p className="t-body">
                {mail.suppression === 'bounce' ? (
                  <>Our emails to {address} bounced. </>
                ) : mail.suppression === 'complaint' ? (
                  <>An email from us to {address} was marked as spam. </>
                ) : (
                  <>Email to {address} is stopped. </>
                )}
                We send nothing to it, receipts included.
              </p>
              {canReplaceAddress(mail.suppression) ? (
                <ButtonLink href={NEW_ADDRESS_PATH}>Give us another address</ButtonLink>
              ) : (
                <ButtonLink href={LEGAL_PLACES.contact.path}>Contact us to start again</ButtonLink>
              )}
            </>
          ) : (
            <>
              <p className="t-body">We write to {address}.</p>
              {MAIL.map((category) => (
                <SettingSwitch
                  key={category}
                  setting={category}
                  on={switchIsOn(category, mail)}
                  {...EMAIL_SWITCHES[category]}
                />
              ))}
              <PauseEmails
                days={EMAIL_PAUSE_DAYS}
                until={mail.pausedUntil && formatDate(mail.pausedUntil, reader)}
              />
            </>
          )}
        </Part>
        {payout.asked && !settings.streamerSafe ? (
          <UnlessSafe>
            <Part id="payout-details" title="Payout details">
              <PayoutDetailsSummary details={payout} reader={reader} />
            </Part>
          </UnlessSafe>
        ) : null}
        {told ? (
          <Part id="notices" title="Notices">
            <p className="t-body">What we told you about our terms and your account.</p>
            <ButtonLink href={NOTICES_PATH}>Read your notices</ButtonLink>
          </Part>
        ) : null}
        <Part id="terms" title="Terms">
          {agreed ? (
            <p className="t-body" data-agreed-terms="">
              You agreed to the <Link href={LEGAL_PLACES.creator.path}>Creator Terms</Link>, version{' '}
              <span data-version="">{agreed.version}</span>, on{' '}
              <span data-agreed-on="">{formatDate(agreed.at, reader)}</span>.
            </p>
          ) : null}
          {agreed && agreed.version !== creatorTermsVersion() ? (
            <p className="t-body">
              They have changed since. <Link href={TERMS_PATH}>Read the new version</Link>.
            </p>
          ) : null}
          <p className="t-body">
            The <Link href={LEGAL_PLACES.privacy.path}>Privacy Policy</Link> says what we keep about
            you.
          </p>
        </Part>
        <Part id="your-data" title="Your data">
          <p className="t-body">
            Your profile, codes, channels, content and messages with us, in one JSON file.
          </p>
          <ButtonLink href="/dashboard/settings/export">Export my data</ButtonLink>
          <p className={`t-body-sm ${styles.quiet}`}>
            Fraud checks and payout details aren’t in it.{' '}
            <Link href={LEGAL_PLACES.contact.path}>Write to us</Link> if you want those too.
          </p>
        </Part>
        <Part id="sign-out" title="Sign out">
          <form method="post" action={SIGN_OUT_PATH} className={styles.signOut}>
            <Button type="submit">Sign out</Button>
            <Button type="submit" variant="ghost" name={EVERYWHERE} value="on">
              Sign out everywhere
            </Button>
          </form>
          <p className={`t-body-sm ${styles.quiet}`}>
            Everywhere means every browser and device. Use it when you’ve lost one.
          </p>
        </Part>
        <Part
          id={CLOSE_ACCOUNT_ID}
          title={closing.creator ? 'Close your account' : 'Delete your account'}
          danger
        >
          <p className="t-body">
            Your code stops working for new orders, and your page comes down. Sales so far still
            clear and get paid. We hold on to your code and page name, so you can come back. What we
            delete stays deleted.
          </p>
          {closing.creator ? (
            <p className="t-body">
              {closing.account
                ? 'Close your creator account alone to keep your games. Delete your account, and they go too.'
                : 'You’re a founder, so your account itself stays: the console opens with it.'}
            </p>
          ) : null}
          {closing.waits && !payout.current ? (
            <p className="t-body" data-closing="no-account">
              You have money waiting, and we don’t know your bank account.{' '}
              <Link href={PAYOUT_DETAILS_PATH}>Add your bank details</Link> first, or we can’t pay
              it out.
            </p>
          ) : null}
          <div className={styles.signOut}>
            {closing.creator ? (
              <CloseAccount
                scope="creator"
                code={creator.code}
                games={closing.games}
                waits={closing.waits}
              />
            ) : null}
            {closing.account ? (
              <CloseAccount
                scope="account"
                code={creator.code}
                games={closing.games}
                waits={closing.waits}
              />
            ) : null}
          </div>
        </Part>
      </div>
    </div>
  );
}
