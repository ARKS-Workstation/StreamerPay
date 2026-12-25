import type { ReactNode } from 'react';

import styles from './referred-by.module.css';

/**
 * Who invited the streamer who is signing up, and that it costs them nothing (plan 12.1, design
 * 7.3, Creator Terms 36.6). `/join` has it over the sign-in buttons, where a press confirms it, and
 * the last step says it once more. What we call the inviter is all it says about them (T51).
 */
export function ReferredBy({
  name,
  id,
  children,
}: {
  name: string;
  id?: string;
  children?: ReactNode;
}) {
  return (
    <div className={styles.referred} data-referred="">
      <p id={id} className="t-body">
        Referred by <bdi className={styles.name}>{name}</bdi>. Their share is paid by StreamerPay
        and doesn’t reduce your earnings.
      </p>
      {children}
    </div>
  );
}
