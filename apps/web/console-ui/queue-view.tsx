import {
  getQueueItem,
  openQueueItems,
  type EvidenceFormat,
  type EvidenceSection,
  type EvidenceValue,
  type Founder,
  type QueueItemDetail,
} from '@sp/db';
import { StatusChip } from '@sp/ui/components';
import { CircleCheck, Clock, MailX, TriangleAlert } from 'lucide-react';
import Link from 'next/link';

import { webSql } from '../lib/db';
import {
  nextInQueue,
  openedItemView,
  queueFormat,
  queueRow,
  type QueueItemView,
} from '../lib/queue';
import { personPath } from '../lib/paths';
import { readerDateContext } from '../lib/reader';
import shared from './console.module.css';
import { LongText } from './long-text';
import { BackToList, QueueDecisions, QueueEmpty, QueueHeading, QueueList } from './queue';
import styles from './queue.module.css';

/** The most items the list shows at once; the rest move up as these are decided. */
const LIST_LIMIT = 100;

/** One value as text, never markup, and kept from reordering what is around it. */
function Value({ value, format }: { value: EvidenceValue; format: EvidenceFormat }) {
  if ('cents' in value) return <span className="t-mono-sm">{format.money(value.cents)}</span>;
  if ('at' in value) return format.date(value.at);
  if ('code' in value) {
    return (
      <code className="t-mono-sm">
        <bdi>{value.code}</bdi>
      </code>
    );
  }
  if ('creator' in value) {
    return (
      <Link href={`/console/creators/${value.creator}`} className="sp-tap">
        <bdi>{value.text}</bdi>
      </Link>
    );
  }
  if ('person' in value) {
    return (
      <Link href={personPath(value.person)} className="sp-tap">
        <bdi>{value.text}</bdi>
      </Link>
    );
  }
  return <bdi>{value.text}</bdi>;
}

/**
 * An item's evidence (design 7.2): a collapsible section each, open to begin with. Strangers write
 * most of it, so it is only ever text: whatever it holds, it wraps, and a long one scrolls inside
 * its own block.
 */
function Evidence({
  sections,
  format,
}: {
  sections: readonly EvidenceSection[];
  format: EvidenceFormat;
}) {
  return (
    <div className={styles.evidence}>
      {sections.map((section, i) => (
        <details key={i} className={styles.section} open>
          <summary>
            <h3 className="t-label">{section.heading}</h3>
          </summary>
          {section.text ? (
            <LongText label={section.heading} className={styles.text}>
              {section.text}
            </LongText>
          ) : null}
          {section.rows && section.rows.length > 0 ? (
            <dl className={`t-body-sm ${styles.rows}`}>
              {section.rows.map((row, j) => (
                <div key={j}>
                  <dt>
                    <bdi>{row.label}</bdi>
                  </dt>
                  <dd>
                    <Value value={row.value} format={format} />
                  </dd>
                </div>
              ))}
            </dl>
          ) : null}
        </details>
      ))}
    </div>
  );
}

function Detail({
  item,
  format,
  next,
  picked,
}: {
  item: QueueItemView;
  format: EvidenceFormat;
  next: string | null;
  /** False for the first item, which only wide screens show before a founder picks one. */
  picked: boolean;
}) {
  return (
    <article className={styles.detail} data-queue-item={item.id} data-picked={picked}>
      <div className={styles.header}>
        <p className={`t-body-sm ${styles.back}`}>
          <BackToList />
        </p>
        <p className={`t-body-sm ${styles.meta}`}>
          {item.kind}
          {item.urgent ? <StatusChip tone="danger" label="Urgent" icon={TriangleAlert} /> : null}
          <span>Opened {item.opened}</span>
        </p>
        <QueueHeading>{item.title}</QueueHeading>
        {item.rule ? (
          <p className={`t-body ${styles.rule}`}>
            <Clock size={16} aria-hidden="true" />
            {item.rule}
          </p>
        ) : null}
        {item.outcome ? (
          <div className={styles.outcome}>
            <p className={`t-body ${styles.rule}`}>
              <CircleCheck size={16} aria-hidden="true" />
              {item.outcome.text}
            </p>
            {item.outcome.reason ? (
              <p className="t-body-sm">
                Reason: <bdi>{item.outcome.reason}</bdi>
              </p>
            ) : null}
            <p className="t-body-sm">
              <Link href={`/console/audit-log?q=${item.id}`} className="sp-tap">
                See it in the audit log
              </Link>
            </p>
          </div>
        ) : null}
      </div>
      <Evidence sections={item.sections} format={format} />
      {item.letter?.blocked ? (
        <p className={`t-body ${styles.rule}`} data-no-letter="">
          <MailX size={16} aria-hidden="true" />
          {item.letter.blocked}
        </p>
      ) : null}
      {item.decisions.length > 0 ? (
        <QueueDecisions
          key={item.id}
          id={item.id}
          title={item.title}
          decisions={item.decisions}
          letter={item.letter}
          read={item.read}
          next={next}
        />
      ) : item.outcome ? null : (
        <p className={`t-body-sm ${shared.muted}`}>
          An earlier version stored this item, so it cannot be decided here.
        </p>
      )}
    </article>
  );
}

/**
 * The queue (plan 14.2, design 7.2 Queue split view): the items waiting beside the one that is
 * open, its evidence and its decisions. A narrow screen shows one or the other; a wide one with
 * nothing picked shows the first item, which is the one to decide next.
 */
export async function QueueView({ founder, item }: { founder: Founder; item?: QueueItemDetail }) {
  const sql = webSql();
  const [{ items, total }, dates] = await Promise.all([
    openQueueItems(sql, { limit: LIST_LIMIT }),
    readerDateContext(),
  ]);
  const format = queueFormat(dates);
  const shown = item ?? (items[0] ? await getQueueItem(sql, items[0].id) : null);
  return (
    <div className={`${shared.page} ${styles.page}`}>
      <div className={styles.top}>
        <h1 className="t-h2">Queue</h1>
        {total > 0 ? (
          <p className={`t-body ${shared.muted}`}>
            {total === 1 ? '1 item waits' : `${total} items wait`} for a decision
            {total > items.length ? `; these are the first ${items.length}` : ''}.
          </p>
        ) : null}
        <p className="t-body-sm">
          <Link href="/console/queue/decided" className="sp-tap">
            Decided items
          </Link>
        </p>
      </div>
      <div className={styles.split} data-picked={item !== undefined}>
        {items.length > 0 ? (
          <QueueList
            rows={items.map((open) => queueRow(open, format))}
            picked={item?.id ?? null}
            shown={shown?.id ?? null}
            label="Items that wait"
          />
        ) : (
          <QueueEmpty />
        )}
        {shown ? (
          <Detail
            item={await openedItemView(shown, format, { id: founder.userId })}
            format={format}
            next={nextInQueue(items, shown.id)}
            picked={item !== undefined}
          />
        ) : null}
      </div>
    </div>
  );
}
