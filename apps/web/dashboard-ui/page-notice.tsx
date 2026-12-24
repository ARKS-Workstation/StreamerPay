'use client';

import { useStreamerSafe } from '@sp/ui/components';

import styles from './dashboard.module.css';

/** Something that a founder took off the creator's own page, as the dashboard tells them. */
export interface TakenOffPage {
  id: string;
  /** What we did: "We took your page down". */
  what: string;
  /** Written out, as the creator reads dates. */
  day: string;
  why: string;
}

/**
 * What was taken off the creator's page, why, and where to write if they disagree (Creator Terms
 * 24.5, 28). It is between us and them: streamer-safe mode says only that there is something to
 * read (design 8.1), and the server then sends no more than that (`null`).
 */
export function PageNotice({
  taken,
  contact,
}: {
  taken: readonly TakenOffPage[] | null;
  contact: string;
}) {
  const safe = useStreamerSafe();
  if (taken === null || safe.on) {
    return (
      <p className={`t-body-sm ${styles.notice}`} data-page-notice="hidden">
        There’s a note from us about your page. Turn off streamer-safe mode to read it.
      </p>
    );
  }
  return (
    <div className={styles.notice} data-page-notice="shown">
      {taken.map(({ id, what, day, why }) => (
        <p key={id} className="t-body-sm">
          {what} on {day}. The reason: {why}
        </p>
      ))}
      <p className="t-body-sm">
        That doesn’t change your code or your game links. If you disagree, write to{' '}
        <a href={`mailto:${contact}`}>{contact}</a> and a person looks at it again.
      </p>
    </div>
  );
}
