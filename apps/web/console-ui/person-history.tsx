import {
  REPLY_CATEGORY_NAMES,
  type HistoryEmail,
  type HistoryEntry,
  type HistoryReply,
  type HistorySupport,
} from '@sp/db';
import { SUPPORT_TOPIC_NAMES } from '@sp/domain';
import { StatusChip, type StatusTone } from '@sp/ui/components';
import { Clock, MailX, Send, Tag, type LucideIcon } from 'lucide-react';
import Link from 'next/link';

import { emailName, notSentWords, outcomeWords, replyNotes, wordsOf } from '../chrome/history-copy';
import shared from './console.module.css';
import { LongText } from './long-text';
import styles from './person-history.module.css';

const STATE: Readonly<
  Record<HistoryEmail['state'], { label: string; tone: StatusTone; icon: LucideIcon }>
> = {
  waiting: { label: 'Waiting', tone: 'info', icon: Clock },
  sent: { label: 'Sent', tone: 'success', icon: Send },
  not_sent: { label: 'Not sent', tone: 'warning', icon: MailX },
};

/** What an entry needs from the page: how the founder reads a moment, and whose address matters. */
interface Reading {
  date: (at: Date) => string;
  /** They have more than one address with us, so each entry says which. */
  several: boolean;
}

function Email({ email, date, several }: Reading & { email: HistoryEmail }) {
  const { state, variant, words } = email;
  const when = date(email.at);
  const text = wordsOf(words);
  const after = state === 'not_sent' ? notSentWords(email) : outcomeWords(email);
  return (
    <>
      <div className={styles.head}>
        <h3 className="t-body-lg">{emailName(email)}</h3>
        <StatusChip {...STATE[state]} />
      </div>
      {variant ? (
        <p className="t-body">
          <Link href={`/console/messages/${variant.id}`}>{variant.subject}</Link>
        </p>
      ) : words && words !== 'sealed' ? (
        <p className="t-body">
          <bdi>{words.subject}</bdi>
        </p>
      ) : null}
      <p className={`t-body-sm ${styles.meta}`}>
        <span data-when="">{state === 'waiting' ? `Queued ${when}` : when}</span>
        {several ? (
          <>
            {' '}
            to <bdi>{email.to}</bdi>
          </>
        ) : null}
      </p>
      {after ? <p className="t-body-sm">{after}</p> : null}
      {text === null ? null : (
        <LongText label={`${emailName(email)}, ${when}`} className={styles.text} role="group">
          {text}
        </LongText>
      )}
    </>
  );
}

function Reply({ reply, date, several }: Reading & { reply: HistoryReply }) {
  const { category, item, words } = reply;
  const when = date(reply.at);
  const text = wordsOf(words) ?? '';
  return (
    <>
      <div className={styles.head}>
        <h3 className="t-body-lg">They wrote</h3>
        {category ? (
          <StatusChip tone="info" label={REPLY_CATEGORY_NAMES[category]} icon={Tag} />
        ) : null}
        {item?.open ? <StatusChip tone="warning" label="Waits for a founder" icon={Clock} /> : null}
      </div>
      {words !== 'sealed' && words.subject ? (
        <p className="t-body">
          <bdi>{words.subject}</bdi>
        </p>
      ) : null}
      <p className={`t-body-sm ${styles.meta}`}>
        <span data-when="">{when}</span>
        {several ? (
          <>
            {' '}
            from <bdi>{reply.from}</bdi>
          </>
        ) : null}
      </p>
      <LongText label={`They wrote, ${when}`} className={styles.text} role="group">
        {text}
      </LongText>
      {replyNotes(reply).map((note) => (
        <p key={note} className="t-body-sm">
          {note}
        </p>
      ))}
      <InQueue item={item} />
    </>
  );
}

/** Where a founder decides about what they wrote, or did. */
function InQueue({ item }: { item: HistoryReply['item'] }) {
  if (!item) return null;
  return (
    <p className="t-body-sm">
      <Link href={`/console/queue/${item.id}`} className="sp-tap">
        {item.open ? 'Decide it in the queue' : 'See it in the queue'}
      </Link>
    </p>
  );
}

function Support({ said, date }: Pick<Reading, 'date'> & { said: HistorySupport }) {
  const { item, reference, topic, words } = said;
  const when = date(said.at);
  return (
    <>
      <div className={styles.head}>
        <h3 className="t-body-lg">They wrote to support</h3>
        <StatusChip
          tone="info"
          label={topic === 'licence' ? 'Licence' : SUPPORT_TOPIC_NAMES[topic]}
          icon={Tag}
        />
        {item?.open ? <StatusChip tone="warning" label="Waits for a founder" icon={Clock} /> : null}
      </div>
      {words !== 'sealed' && words.subject ? (
        <p className="t-body">
          <bdi>{words.subject}</bdi>
        </p>
      ) : null}
      <p className={`t-body-sm ${styles.meta}`}>
        <span data-when="">{when}</span> {said.senderCheck ? 'by email' : 'on the form'}, #
        {reference}
      </p>
      <LongText label={`They wrote to support, ${when}`} className={styles.text} role="group">
        {wordsOf(words) ?? ''}
      </LongText>
      <InQueue item={item} />
    </>
  );
}

/**
 * What went between us and somebody, the newest first (plan 14.2): a page of it, with the way to
 * the one before.
 */
export function PersonHistory({
  entries,
  older,
  newest,
  ...reading
}: Reading & {
  entries: readonly HistoryEntry[];
  /** Where the page after this one is; null when these are the last. */
  older: string | null;
  /** Where the newest are, on any other page. */
  newest: string | null;
}) {
  return (
    <>
      {entries.length > 0 ? (
        <ol className={styles.list}>
          {entries.map((entry) => (
            <li key={entry.id} className={styles.entry} data-history={entry.what}>
              {entry.what === 'email' ? (
                <Email email={entry} {...reading} />
              ) : entry.what === 'support' ? (
                <Support said={entry} date={reading.date} />
              ) : (
                <Reply reply={entry} {...reading} />
              )}
            </li>
          ))}
        </ol>
      ) : (
        <p className={`t-body ${shared.muted}`}>
          {newest ? 'Nothing earlier.' : 'Nothing yet: we have not written, and neither have they.'}
        </p>
      )}
      {older || newest ? (
        <p className={`t-body-sm ${styles.pager}`}>
          {newest ? (
            <Link href={newest} className="sp-tap">
              Newest messages
            </Link>
          ) : null}
          {older ? (
            <Link href={older} className="sp-tap">
              Earlier messages
            </Link>
          ) : null}
        </p>
      ) : null}
    </>
  );
}
