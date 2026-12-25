import {
  addressMail,
  creatorCases,
  creatorNotes,
  creatorNotices,
  getCreator,
  personOf,
  type AddressMail,
  type CreatorProfile,
} from '@sp/db';
import { channelPageUrl, creatorPagePath } from '@sp/domain';
import { noticeDay } from '@sp/emails';
import { StatusChip } from '@sp/ui/components';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';

import {
  closureWords,
  invitedWords,
  payoutWords,
  PLATFORM_NAMES,
  referralWords,
  STANDING,
  TIER_NAMES,
} from '../../../../../chrome/creator-copy';
import { canStop } from '../../../../../chrome/lead-copy';
import styles from '../../../../../console-ui/console.module.css';
import {
  ActionButtons,
  CorrectionActions,
  SignInActions,
} from '../../../../../console-ui/creator-actions';
import { CreatorCases, CreatorNotices } from '../../../../../console-ui/creator-cases';
import { STANDING_ICON } from '../../../../../console-ui/creator-icons';
import { CreatorNotes } from '../../../../../console-ui/creator-notes';
import own from '../../../../../console-ui/creators.module.css';
import { AddressFacts, PersonRecord } from '../../../../../console-ui/person-record';
import { StopEmailsButton } from '../../../../../console-ui/stop-emails';
import { requireConsoleViewer } from '../../../../../lib/console-viewer';
import {
  accountActions,
  closeSecond,
  corrections,
  signInNotices,
} from '../../../../../lib/creator-actions';
import { webSql } from '../../../../../lib/db';
import { webPublicOrigin } from '../../../../../lib/env';
import { consoleMoment } from '../../../../../lib/leads';
import { readerDateContext } from '../../../../../lib/reader';

export const metadata: Metadata = { title: 'Creator · Console · StreamerPay' };

/** Days here are the ones that our notices to them name. */
const day = noticeDay;

function Channel({ channel }: { channel: CreatorProfile['channels'][number] }) {
  const { platform, platformChannelId, login, displayName, verifiedVia, verifiedAt } = channel;
  const url = channelPageUrl({ platform, platformChannelId, login });
  const name = <bdi>{displayName ?? login ?? platformChannelId}</bdi>;
  return (
    <>
      {url ? (
        <a href={url} target="_blank" rel="noopener noreferrer" className="sp-tap">
          {name}
        </a>
      ) : (
        name
      )}{' '}
      on {PLATFORM_NAMES[platform]}, proved{' '}
      {verifiedVia === 'oauth' ? 'by signing in' : 'with a code in its description'} on{' '}
      {day(verifiedAt)}
    </>
  );
}

/** Who they are to us: all that a founder looks at before they decide something. */
function Facts({
  creator,
  mail,
  joined,
}: {
  creator: CreatorProfile;
  mail: readonly AddressMail[];
  joined: string;
}) {
  const { handle, standing, email, codes, channels, referral, signIns, closure } = creator;
  const page = creatorPagePath(handle);
  return (
    <dl className={`t-body ${styles.facts}`}>
      <dt>Page</dt>
      <dd>
        {standing === 'open' ? (
          <a href={page} className="sp-tap">
            {page}
          </a>
        ) : (
          page
        )}{' '}
        <Link href={`/console/creators/pages?page=${handle}`} className="sp-tap">
          (what is on it)
        </Link>
      </dd>
      <dt>Email</dt>
      <dd>
        {email ? (
          <a href={`mailto:${email}`} className="sp-tap">
            <bdi>{email}</bdi>
          </a>
        ) : (
          'None any more: the account is deleted'
        )}
      </dd>
      <dt>Code</dt>
      {codes.length === 0 ? <dd>None yet: they have not proved a channel</dd> : null}
      {codes.map(({ code, primary }) => (
        <dd key={code}>
          <span className="t-mono">{code}</span>
          {primary ? null : ', from before'}
        </dd>
      ))}
      <dt>Channels</dt>
      {channels.length === 0 ? <dd>None</dd> : null}
      {channels.map((channel) => (
        <dd key={channel.platformChannelId}>
          <Channel channel={channel} />
        </dd>
      ))}
      <dt>Joined</dt>
      <dd data-when="">{joined}</dd>
      <dt>Terms</dt>
      <dd>
        {creator.agreed
          ? `Agreed to version ${creator.agreed.version} on ${day(creator.agreed.at)}`
          : 'Not agreed yet, so nothing of theirs works'}
      </dd>
      <dt>Active</dt>
      <dd>
        {creator.activatedAt
          ? `Since ${day(creator.activatedAt)}`
          : 'Not yet: they haven’t shown one of our games with a link that works'}
      </dd>
      <dt>Invited by</dt>
      <dd>
        {referral ? (
          <>
            <Link href={`/console/creators/${referral.by.id}`} className="sp-tap">
              <bdi>{referral.by.name}</bdi>
            </Link>{' '}
            on {day(referral.since)}. {referralWords(referral)}
          </>
        ) : (
          'Nobody'
        )}
      </dd>
      <dt>They invited</dt>
      <dd>{invitedWords(creator.invited)}</dd>
      <dt>Sales</dt>
      <dd>
        <Link href={`/console/creators/${creator.id}/sales`} className="sp-tap">
          Look through them
        </Link>
        , to credit one, hold it or take it back
      </dd>
      <dt>Payouts</dt>
      <dd>{payoutWords(creator.holds, day)}</dd>
      {creator.firstPayoutAt ? <dd>The first was paid on {day(creator.firstPayoutAt)}</dd> : null}
      <dt>Signs in with</dt>
      {signIns.length === 0 ? <dd>Nothing at the moment</dd> : null}
      {signIns.map(({ provider, lastAt }) => (
        <dd key={`${provider} ${lastAt.toISOString()}`}>
          {PLATFORM_NAMES[provider]}, last on {day(lastAt)}
        </dd>
      ))}
      {mail.length > 0 ? <AddressFacts mail={mail} /> : null}
      {creator.pausedUntil && mail.some(({ paused }) => paused) ? (
        <dd>The pause ends on {day(creator.pausedUntil)}.</dd>
      ) : null}
      {closure ? (
        <>
          <dt>Closed</dt>
          <dd>{closureWords(closure)(day)}</dd>
        </>
      ) : null}
    </dl>
  );
}

/**
 * A creator's own page (plan 14.2): who they are to us, the cases about their account, what a
 * founder can change, our notes, what we told them, everything that went between us, and the
 * stages that they reached.
 */
export default async function CreatorPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requireConsoleViewer();
  const { id } = await params;
  const { before } = await searchParams;
  const sql = webSql();
  const now = new Date();
  const [creator, person] = await Promise.all([getCreator(sql, id, now), personOf(sql, id)]);
  if (!creator || !person) notFound();
  const [cases, notes, notices, mail, dates] = await Promise.all([
    creatorCases(sql, creator.id),
    creatorNotes(sql, creator.id),
    creatorNotices(sql, creator.id, now),
    Promise.all(person.emails.map((email) => addressMail(sql, email, now))),
    readerDateContext(),
  ]);
  const when = consoleMoment(dates);
  const reading = { now, origin: webPublicOrigin() };
  const actions = accountActions(creator, cases, reading);
  const { stays, ...correct } = corrections(creator, reading);
  const closed = creator.standing === 'closed';
  const { label, tone } = STANDING[creator.standing];

  return (
    <div className={styles.page} data-creator={creator.standing}>
      <p className={`t-body-sm ${styles.address}`}>
        <Link href="/console/creators" className="sp-tap">
          Creators
        </Link>{' '}
        / <bdi>{creator.name}</bdi>
      </p>
      <div className={styles.section}>
        <h1 className={`t-h2 ${styles.address}`}>
          <bdi>{creator.name}</bdi>
        </h1>
        <p className={`t-body ${styles.stands}`}>
          <StatusChip tone={tone} label={label} icon={STANDING_ICON[creator.standing]} />
          <span>
            <bdi>@{creator.handle}</bdi>, {TIER_NAMES[creator.tier].toLowerCase()} tier
          </span>
        </p>
        <Facts creator={creator} mail={mail} joined={when(creator.joinedAt)} />
      </div>
      {cases.length > 0 ? (
        <section className={styles.section} aria-labelledby="cases">
          <h2 className="t-h3" id="cases">
            Cases
          </h2>
          <CreatorCases
            cases={cases}
            actions={actions.cases}
            standing={creator.standing}
            now={now}
            day={day}
          />
        </section>
      ) : null}
      <section className={styles.section} aria-labelledby="changes">
        <h2 className="t-h3" id="changes">
          Change something
        </h2>
        <p className={`t-body-sm ${styles.muted}`}>
          Each asks before it does anything, and shows you what they read. Who changed what is in
          the <Link href={`/console/audit-log?q=${creator.id}`}>audit log of this account</Link>.
        </p>
        <div className={own.group}>
          <h3 className="t-label">Account</h3>
          {closed && actions.account.length === 0 ? (
            <p className="t-body">It is closed, so nothing is left to change here.</p>
          ) : null}
          <ActionButtons creatorId={creator.id} actions={actions.account} />
        </div>
        {stays.length > 0 || correct.inviter || correct.onePerson || correct.codes.length > 0 ? (
          <div className={own.group}>
            <h3 className="t-label">Inviter and code</h3>
            {stays.map((line) => (
              <p key={line} className={`t-body-sm ${styles.muted}`}>
                {line}
              </p>
            ))}
            <CorrectionActions creatorId={creator.id} {...correct} />
          </div>
        ) : null}
        {closed ? null : (
          <>
            <div className={own.group}>
              <h3 className="t-label">Emails to them</h3>
              <div className={own.inARow}>
                <ActionButtons creatorId={creator.id} actions={actions.emails} />
                {creator.email ? (
                  <StopEmailsButton address={creator.email} stops={mail.some(canStop)} />
                ) : null}
              </div>
            </div>
            {actions.watching.length > 0 ? (
              <div className={own.group}>
                <h3 className="t-label">Watching their channel</h3>
                <ActionButtons creatorId={creator.id} actions={actions.watching} />
              </div>
            ) : null}
            <div className={own.group}>
              <h3 className="t-label">Signing in</h3>
              <SignInActions
                creatorId={creator.id}
                actions={actions.signIn}
                hasAccounts={creator.signIns.length > 0}
                notices={signInNotices(reading)}
                second={closeSecond(creator, reading)}
              />
            </div>
          </>
        )}
      </section>
      <section className={styles.section} aria-labelledby="notes">
        <h2 className="t-h3" id="notes">
          Notes
        </h2>
        <CreatorNotes
          creatorId={creator.id}
          notes={notes.map((note) => ({
            id: note.id,
            body: note.body,
            by: note.writtenBy ?? 'A founder',
            at: when(note.writtenAt),
          }))}
        />
      </section>
      <section className={styles.section} aria-labelledby="notices">
        <h2 className="t-h3" id="notices">
          What we told them about their account
        </h2>
        <CreatorNotices notices={notices} day={day} />
      </section>
      <PersonRecord
        person={person}
        path={`/console/creators/${creator.id}`}
        before={before}
        dates={dates}
      />
    </div>
  );
}
