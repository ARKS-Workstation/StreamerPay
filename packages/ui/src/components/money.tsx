'use client';

import {
  Check,
  CircleAlert,
  CircleCheck,
  CirclePause,
  Clock,
  Lock,
  Send,
  Undo2,
  type LucideIcon,
} from 'lucide-react';

import { formatMoney } from '../format';
import { useCountUp } from '../motion/use-count-up';
import { Icon } from './icon';
import styles from './money.module.css';
import { MONEY_MASK, useStreamerSafe } from './streamer-safe';
import { Tooltip } from './tooltip';

/**
 * A money figure (design 4.3, 7.2, 8.1): always `$` and two decimals from integer cents, in one of
 * four mono sizes, or small in the line under the payout bar. In streamer-safe mode it is masked
 * before render: the mask is the same width whatever the value, and the amount is in neither the
 * markup nor the accessible name. `null` is an amount the server kept back because the mode is on: it
 * shows as the same mask. Zero shows in text-3; a negative amount in danger with an icon and the
 * sentence that explains it; a figure that is told what its reader last saw of it counts up to a
 * value that rose (6.2), never while masked.
 */
export type MoneySize = 'mono-sm' | 'mono' | 'mono-lg' | 'mono-xl' | 'mono-display';

export interface MoneyProps {
  cents: bigint | null;
  size?: MoneySize;
  /**
   * What its reader last saw of it, to count up from (6.2): null when nothing yet. Left out, the
   * figure never counts.
   */
  seen?: bigint | null;
  /** For a negative amount: the sentence under it (9.4 "Negative balance"). */
  negativeNote?: string;
  /** Mask regardless of the mode (a payout detail always hidden until revealed). */
  masked?: boolean;
  className?: string;
}

export function Money({ cents, size = 'mono', seen, negativeNote, masked, className }: MoneyProps) {
  const safe = useStreamerSafe();
  const classes = (...extra: (string | undefined)[]) =>
    [`t-${size}`, styles.money, ...extra, className ?? ''].filter(Boolean).join(' ');
  if (cents === null || (masked ?? safe.on)) {
    return (
      <span
        className={classes(styles.masked)}
        data-money="masked"
        role="img"
        aria-label="Amount hidden"
      >
        <span aria-hidden="true">{MONEY_MASK}</span>
      </span>
    );
  }
  if (cents < 0n) {
    return (
      <span className={styles.negativeBlock} data-money="negative">
        <span className={classes(styles.negative, styles.negativeFigure)}>
          <Icon icon={CircleAlert} size={size === 'mono' ? 16 : 20} />
          {formatMoney(cents)}
        </span>
        {negativeNote ? <p className={`t-body-sm ${styles.negativeNote}`}>{negativeNote}</p> : null}
      </span>
    );
  }
  const shown = {
    className: classes(cents === 0n ? styles.zero : ''),
    'data-money': cents === 0n ? 'zero' : 'amount',
  };
  // Zero counts too: the first sale counts up from it.
  if (seen !== undefined) return <CountingMoney cents={cents} seen={seen} {...shown} />;
  return <span {...shown}>{formatMoney(cents)}</span>;
}

function CountingMoney({
  cents,
  seen,
  ...shown
}: {
  cents: bigint;
  seen: bigint | null;
  className: string;
  'data-money': string;
}) {
  const { value, delta } = useCountUp(cents, seen);
  return (
    <span {...shown}>
      <span aria-hidden="true">{formatMoney(value)}</span>
      <span className="sp-visually-hidden">{formatMoney(cents)}</span>
      {delta > 0n ? (
        <span aria-hidden="true" className="sp-delta t-body-sm">
          {' '}
          {formatMoney(delta, { delta: true })}
        </span>
      ) : null}
    </span>
  );
}

/** The money states of plan 5.6 (design 2.3). */
export type MoneyState =
  'pending' | 'reserved' | 'held' | 'cleared' | 'in_payout' | 'paid' | 'reversed';

export const MONEY_STATE: Record<MoneyState, { label: string; icon: LucideIcon }> = {
  pending: { label: 'Pending', icon: Clock },
  reserved: { label: 'Reserved', icon: Lock },
  held: { label: 'Held', icon: CirclePause },
  cleared: { label: 'Cleared', icon: CircleCheck },
  in_payout: { label: 'In payout', icon: Send },
  paid: { label: 'Paid', icon: Check },
  reversed: { label: 'Reversed', icon: Undo2 },
};

/**
 * A money state chip (design 2.3, 7.2): colour gives the family, the icon and word give the state,
 * so it never relies on colour. The tooltip explains the state in one sentence (9.4), with its
 * figures and dates filled in by the caller.
 */
export function MoneyStateChip({
  state,
  explanation,
}: {
  state: MoneyState;
  explanation?: string;
}) {
  const { label, icon } = MONEY_STATE[state];
  const chip = (
    <span
      className={`t-body-sm ${styles.chip} ${styles[state]}`}
      data-state-chip={state}
      tabIndex={explanation ? 0 : undefined}
    >
      <Icon icon={icon} size={14} />
      {label}
    </span>
  );
  return explanation ? <Tooltip content={explanation}>{chip}</Tooltip> : chip;
}
