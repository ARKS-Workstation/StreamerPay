'use client';

import type { SeenMoney } from '@sp/db';
import { Money, MoneyStateChip, useStreamerSafe } from '@sp/ui/components';
import { useEffect } from 'react';

import type { BalanceView, StateAmount } from '../lib/money';
import styles from './dashboard.module.css';
import money from './money.module.css';
import { lastSeen, saw } from './seen-money';

const BELOW_ZERO =
  'Your balance is below zero after a refund on a sale we’d already paid you for. We’ll take it out of your next earnings. We never take money from your bank.';

const SENT = {
  in_payout: 'On its way to your bank',
  paid: 'Sent to your bank so far',
} as const;

/** The figures that count up. Money that goes on hold is no news to celebrate. */
const COUNTS: {
  [state in StateAmount['state']]?: 'clearedCents' | 'pendingCents' | 'reservedCents';
} = { cleared: 'clearedCents', pending: 'pendingCents', reserved: 'reservedCents' };

/**
 * What a creator's money is doing (plan 5.6, 9.4; design 7.2 Balance summary): what the next payout
 * comes to so far, beside it what is not theirs to have yet, and then what was sent. A figure that
 * rose since they last saw it counts up (6.2), on whichever page shows it first.
 */
export function BalanceSummary({
  balance: { clearedCents, waiting, sent },
  handle,
  seen,
}: {
  balance: BalanceView;
  /** Whose it is. */
  handle: string;
  /** What they last saw of it when the page was made. */
  seen: SeenMoney;
}) {
  const { on: safe } = useStreamerSafe();
  const last = lastSeen(handle, seen);
  useEffect(() => {
    if (safe) return;
    const now: Partial<SeenMoney> = {};
    for (const { state, cents } of [
      { state: 'cleared', cents: clearedCents } as const,
      ...waiting,
    ]) {
      const figure = COUNTS[state];
      if (figure && cents !== null && cents >= 0n) now[figure] = cents;
    }
    saw(handle, seen, now);
  }, [safe, clearedCents, waiting, handle, seen]);
  const belowZero = !safe && clearedCents !== null && clearedCents < 0n;
  return (
    <div className={money.balance} data-balance={belowZero ? 'below zero' : ''}>
      <div className={money.figures}>
        <div className={money.ready}>
          <Money
            cents={clearedCents}
            size="mono-display"
            seen={last.clearedCents}
            negativeNote={BELOW_ZERO}
          />
          {belowZero ? null : (
            <p className={`t-body ${styles.quiet}`}>Cleared, ready for your next payout</p>
          )}
        </div>
        <dl className={money.waiting}>
          {waiting.map(({ state, cents, meaning }) => {
            const figure = COUNTS[state];
            return (
              <div key={state} data-waiting={state}>
                <dt>
                  <MoneyStateChip state={state} />
                </dt>
                <dd>
                  <Money cents={cents} size="mono-lg" {...(figure ? { seen: last[figure] } : {})} />
                </dd>
                <dd className={`t-body-sm ${money.meaning}`}>{meaning}</dd>
              </div>
            );
          })}
        </dl>
      </div>
      {sent.length > 0 ? (
        <ul className={money.lines} aria-label="Sent">
          {sent.map(({ state, cents }) => (
            <li key={state} data-sent={state}>
              <MoneyStateChip state={state} />
              <Money cents={cents} />
              <span className={`t-body-sm ${styles.quiet}`}>
                {state === 'paid' ? SENT.paid : SENT.in_payout}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
