import type { AccountNotice, CreatorCase, CreatorStanding } from '@sp/db';
import { caseStep } from '@sp/domain';
import { StatusChip } from '@sp/ui/components';

import { caseTitle, caseWords, deliveryWords } from '../chrome/creator-copy';
import type { ActionView } from '../lib/creator-actions';
import styles from './console.module.css';
import { ActionButtons } from './creator-actions';
import { CASE_ICON } from './creator-icons';
import own from './creators.module.css';
import { LongText } from './long-text';
import history from './person-history.module.css';

/** Writes a day as our notices to the creator write it. */
type Day = (at: Date) => string;

/** What a founder wrote down about a case, with its own lines. */
const Written = ({ label, children }: { label: string; children: string }) => (
  <LongText label={label} className={own.written} role="group">
    {children}
  </LongText>
);

function Case({
  one,
  actions,
  standing,
  now,
  day,
}: {
  one: CreatorCase;
  actions: readonly ActionView[];
  standing: CreatorStanding;
  now: Date;
  day: Day;
}) {
  const { warning, suspension, suspendedBy } = one;
  const step = caseStep(one, now);
  const { label, tone, says } = caseWords(one, step, { date: day, now, standing });
  return (
    <>
      <div className={history.head}>
        <h3 className="t-body-lg">{caseTitle(one)}</h3>
        <StatusChip tone={tone} label={label} icon={CASE_ICON[tone]} />
      </div>
      <p className="t-body">{says}</p>
      <dl className={`t-body-sm ${styles.facts} ${own.facts}`}>
        <dt>Opened</dt>
        <dd>{day(one.openedAt)}</dd>
        {warning ? (
          <>
            <dt>To fix</dt>
            <dd>
              <Written label="What we asked them to fix">{warning.problem}</Written>
            </dd>
          </>
        ) : null}
        {suspension ? (
          <>
            <dt>Suspended</dt>
            <dd>
              {day(suspension.at)}, by <bdi>{suspendedBy?.email ?? 'a founder'}</bdi>. If they
              object, somebody else among us looks at it (Creator Terms 28.2).
            </dd>
            <dt>Based on</dt>
            <dd>
              <Written label="What it is based on">{suspension.facts}</Written>
              {suspension.withheld ? (
                <span className={styles.muted}>They read that we keep the details back.</span>
              ) : null}
            </dd>
          </>
        ) : null}
        {suspension?.finding ? (
          <>
            <dt>{suspension.reason === 'age' ? 'In writing' : 'The review found'}</dt>
            <dd>
              <Written label="What the review found">{suspension.finding}</Written>
            </dd>
          </>
        ) : null}
      </dl>
      <ActionButtons creatorId={one.creatorId} actions={actions} />
    </>
  );
}

/** The cases about somebody's account, the newest first (Creator Terms 27 to 30). */
export function CreatorCases({
  cases,
  actions,
  ...reading
}: {
  cases: readonly CreatorCase[];
  /** What can be done about each that is open, by its ID. */
  actions: Readonly<Record<string, readonly ActionView[]>>;
  /** Where the account stands. */
  standing: CreatorStanding;
  now: Date;
  day: Day;
}) {
  return (
    <ul className={history.list}>
      {cases.map((one) => (
        <li key={one.id} className={history.entry} data-case={caseStep(one, reading.now).step}>
          <Case one={one} actions={actions[one.id] ?? []} {...reading} />
        </li>
      ))}
    </ul>
  );
}

/** What we told somebody about their account, and whether it reached them (34.8). */
export function CreatorNotices({ notices, day }: { notices: readonly AccountNotice[]; day: Day }) {
  if (notices.length === 0) {
    return <p className={`t-body ${styles.muted}`}>We have not told them anything about it yet.</p>;
  }
  return (
    <ul className={history.list}>
      {notices.map((notice) => (
        <li key={notice.id} className={history.entry} data-notice-kind={notice.kind}>
          <h3 className="t-body-lg">{notice.subject}</h3>
          <p className={`t-body-sm ${history.meta}`}>{deliveryWords(notice, day)}</p>
          <details className={own.said}>
            <summary className="t-body-sm">What it says</summary>
            <LongText label={notice.subject} className={history.text} role="group">
              {notice.body}
            </LongText>
          </details>
        </li>
      ))}
    </ul>
  );
}
