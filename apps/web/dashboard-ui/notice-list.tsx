'use client';

import { EmptyState, useStreamerSafe } from '@sp/ui/components';
import { EyeOff, MailOpen } from 'lucide-react';

import { NoticesSeen } from './account-news';
import styles from './notices.module.css';

/** A notice, ready to show. */
export interface NoticeView {
  id: string;
  title: string;
  /** The day we wrote it, as the reader writes dates. */
  day: string;
  /** Each paragraph: its text, with our own links to click on. */
  paragraphs: (string | { href: string })[][];
  /** The day its time starts, when our email with it did not reach them. */
  startsOn: string | null;
}

/**
 * What we told a creator, the newest first. Opening it is reading it. While streamer-safe mode is
 * on none of it is here, and nothing counts as read.
 */
export function NoticeList({ notices }: { notices: NoticeView[] | null }) {
  const safe = useStreamerSafe();
  if (safe.on || notices === null) {
    return (
      <EmptyState icon={EyeOff} title="Your notices are hidden" titleAs="h2">
        Turn streamer-safe mode off to read them.
      </EmptyState>
    );
  }
  const [newest] = notices;
  if (!newest) {
    return (
      <EmptyState icon={MailOpen} title="No notices" titleAs="h2">
        If our terms change, or we decide something about your account, you’ll read it here.
      </EmptyState>
    );
  }
  return (
    <div className={styles.list}>
      {notices.map(({ id, title, day, paragraphs, startsOn }) => (
        <article key={id} className={styles.notice} aria-labelledby={`notice-${id}`} data-notice="">
          <p className={`t-body-sm ${styles.quiet}`}>{day}</p>
          <div className={styles.text}>
            <h2 id={`notice-${id}`} className="t-h4">
              {title}
            </h2>
            {startsOn ? (
              <p className={`t-body ${styles.quiet}`}>
                Our email with this didn’t reach you, so any time it gives you starts on {startsOn}.
              </p>
            ) : null}
            {paragraphs.map((parts, i) => (
              <p key={i} className="t-body">
                {parts.map((part, j) =>
                  typeof part === 'string' ? (
                    part
                  ) : (
                    <a key={j} href={part.href}>
                      {part.href}
                    </a>
                  ),
                )}
              </p>
            ))}
          </div>
        </article>
      ))}
      <NoticesSeen newest={newest.id} read />
    </div>
  );
}
