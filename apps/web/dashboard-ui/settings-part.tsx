import type { ReactNode } from 'react';

import styles from './settings.module.css';

/** A part of a page of settings (design 7.3): its name, and beside it what can be done. */
export function Part({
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
