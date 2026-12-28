'use client';

import type { ReactNode } from 'react';

import styles from './money.module.css';
import { PRIVATE_MASK, useStreamerSafe } from './streamer-safe';

/**
 * A private detail that is not an amount: the account email, a payout detail (design 8.1). While
 * streamer-safe mode is on it is replaced before render by the same dots, whatever it says, and
 * announced as hidden. `null` is a detail the server kept back because the mode is on.
 */
export function PrivateText({ value, label }: { value: ReactNode; label: string }) {
  const safe = useStreamerSafe();
  if (value === null || safe.on) {
    return (
      <span
        className={styles.masked}
        data-private="masked"
        role="img"
        aria-label={`${label} hidden`}
      >
        <span aria-hidden="true">{PRIVATE_MASK}</span>
      </span>
    );
  }
  return <span data-private="shown">{value}</span>;
}
