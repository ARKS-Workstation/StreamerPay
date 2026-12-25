'use client';

import { PAYOUT_DETAILS_PATH } from '@sp/domain/links';
import { ButtonLink, Icon, Money, useStreamerSafe } from '@sp/ui/components';
import { growSegment, pulseOnce } from '@sp/ui/motion';
import { CirclePause } from 'lucide-react';
import Link from 'next/link';
import { useLayoutEffect, useRef } from 'react';

import type { PayoutBarView } from '../lib/money';
import styles from './payout-bar.module.css';

/** What this device last saw, in whole percents of what a payout takes. */
function lastSeen(key: string): { cleared: number; total: number } | null {
  try {
    const [, cleared, total] = /^(\d{1,9}),(\d{1,9})$/.exec(localStorage.getItem(key) ?? '') ?? [];
    return cleared && total ? { cleared: Number(cleared), total: Number(total) } : null;
  } catch {
    return null;
  }
}

function remember(key: string, { cleared, total }: { cleared: number; total: number }): void {
  try {
    localStorage.setItem(key, `${cleared},${total}`);
  } catch {
    // Private mode or storage full: the next visit simply shows the bar as it is.
  }
}

/**
 * How far a creator is from their next payout (plan 9.10, design 7.2 Payout bar). The words above it
 * and beside the amounts say everything that the bar shows, so it is a picture and no more. It grows
 * from what this device last saw, and its mark pulses when a payout is reached (6.2); it never moves
 * back. Streamer-safe mode hides the amounts and nothing else (8.1).
 */
export function PayoutBar({
  bar: { label, facts, cleared, total, cents, held, bankDetails },
  handle,
}: {
  bar: PayoutBarView;
  handle: string;
}) {
  const { on: safe } = useStreamerSafe();
  const clearedPart = useRef<SVGRectElement>(null);
  const totalPart = useRef<SVGRectElement>(null);
  const mark = useRef<SVGRectElement>(null);
  const key = `payout-bar:${handle}`;
  useLayoutEffect(() => {
    const before = lastSeen(key);
    remember(key, { cleared, total });
    if (!before) return;
    const grow = (part: SVGRectElement | null, from: number, to: number) =>
      part && from < to ? growSegment(part, from / to, 1) : [];
    const played = [
      ...grow(clearedPart.current, before.cleared, cleared),
      ...grow(totalPart.current, before.total, total),
    ];
    if (before.total >= 100 || total < 100) return;
    void Promise.allSettled(played.map(({ finished }) => finished)).then(() => {
      if (mark.current) pulseOnce(mark.current);
    });
  }, [key, cleared, total]);

  // The whole track is what a payout takes, or what there is when that is more.
  const track = Math.max(100, total);
  const at = (percent: number) => `${Math.round((percent / track) * 1000) / 10}%`;
  return (
    <div className={styles.payout} data-payout-bar="">
      <p className="t-body" data-bar-label="">
        {label}
      </p>
      <svg className={styles.bar} aria-hidden="true" focusable="false">
        <defs>
          <clipPath id="payout-bar-track">
            <rect y="4" width="100%" height="8" rx="4" />
          </clipPath>
          <pattern
            id="payout-bar-stripes"
            width="8"
            height="8"
            patternUnits="userSpaceOnUse"
            patternTransform="rotate(45)"
          >
            <rect width="4" height="8" className={styles.stripe} />
          </pattern>
        </defs>
        <g clipPath="url(#payout-bar-track)">
          <rect y="4" width="100%" height="8" className={styles.track} />
          {total > cleared ? (
            <rect
              ref={totalPart}
              className="sp-bar-segment"
              y="4"
              width={at(total)}
              height="8"
              fill="url(#payout-bar-stripes)"
              data-bar="pending"
            />
          ) : null}
          {cleared > 0 ? (
            <rect
              ref={clearedPart}
              className={`${styles.cleared} sp-bar-segment`}
              y="4"
              width={at(cleared)}
              height="8"
              data-bar="cleared"
            />
          ) : null}
        </g>
        <rect x="0.5" y="4.5" height="7" rx="3.5" className={styles.outline} />
        <rect
          ref={mark}
          x={at(100)}
          width="2"
          height="16"
          className={styles.mark}
          data-bar="mark"
        />
      </svg>
      <p className={`t-mono-sm ${styles.facts}`} data-bar-facts="">
        <Money cents={cents} size="mono-sm" /> {facts.join(' · ')}
      </p>
      {held ? (
        <p className={`t-body-sm ${styles.held}`} data-held-note="">
          <Icon icon={CirclePause} size={16} />
          <span>
            <Money cents={held.cents} size="mono-sm" /> is on hold.{' '}
            <Link href="/dashboard/money#on-hold">See why</Link>
          </span>
        </p>
      ) : null}
      {bankDetails === 'add' || (bankDetails === 'check' && !safe) ? (
        <div className={styles.bank}>
          {bankDetails === 'check' ? <p className="t-body">Your bank sent a payout back.</p> : null}
          <div>
            <ButtonLink href={PAYOUT_DETAILS_PATH} variant="primary">
              {bankDetails === 'check' ? 'Check your bank details' : 'Add bank details'}
            </ButtonLink>
          </div>
        </div>
      ) : null}
    </div>
  );
}
