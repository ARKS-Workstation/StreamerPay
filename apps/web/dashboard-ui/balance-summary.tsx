'use client';

import { Money, MoneyStateChip, useStreamerSafe } from '@sp/ui/components';

import type { BalanceView } from '../lib/money';
import styles from './dashboard.module.css';
import money from './money.module.css';

const BELOW_ZERO =
  'Your balance is below zero after a refund on a sale we’d already paid you for. We’ll take it out of your next earnings. We never take money from your bank.';

const SENT = {
  in_payout: 'On its way to your bank',
  paid: 'Sent to your bank so far',
} as const;

/**
 * What a creator's money is doing (plan 5.6, 9.4; design 7.2 Balance summary): what the next payout
 * comes to so far, beside it what is not theirs to have yet, then what was sent, and what is on hold
 * and why (Creator Terms 27.3). A figure that rose since this device last saw it counts up (6.2), on
 * whichever page shows it first.
 */
export function BalanceSummary({
  balance: { clearedCents, waiting, sent, holds },
  handle,
}: {
  balance: BalanceView;
  /** Whose it is: a device remembers what it last saw of each creator's figures. */
  handle: string;
}) {
  const { on: safe } = useStreamerSafe();
  const lastSeen = (figure: string) => `earned:${handle}:${figure}`;
  const belowZero = !safe && clearedCents !== null && clearedCents < 0n;
  return (
    <div className={money.balance} data-balance={belowZero ? 'below zero' : ''}>
      <div className={money.figures}>
        <div className={money.ready}>
          <Money
            cents={clearedCents}
            size="mono-display"
            countUp={lastSeen('cleared')}
            negativeNote={BELOW_ZERO}
          />
          {belowZero ? null : (
            <p className={`t-body ${styles.quiet}`}>Cleared, ready for your next payout</p>
          )}
        </div>
        <dl className={money.waiting}>
          {waiting.map(({ state, cents, meaning }) => (
            <div key={state} data-waiting={state}>
              <dt>
                <MoneyStateChip state={state} />
              </dt>
              <dd>
                {/* Money that goes on hold is no news to celebrate. */}
                <Money
                  cents={cents}
                  size="mono-lg"
                  {...(state === 'held' ? {} : { countUp: lastSeen(state) })}
                />
              </dd>
              <dd className={`t-body-sm ${money.meaning}`}>{meaning}</dd>
            </div>
          ))}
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
      {!safe && holds && holds.length > 0 ? (
        <div className={styles.section} data-holds="">
          <ul className={money.lines} aria-label="On hold">
            {holds.map(({ cents, text }) => (
              <li key={text}>
                <Money cents={cents} />
                <span className="t-body">{text}</span>
              </li>
            ))}
          </ul>
          <p className={`t-body-sm ${styles.quiet}`}>
            There’s nothing to do unless we email you. A hold isn’t a penalty: when it ends without
            a problem, the money goes out with your next payout.
          </p>
        </div>
      ) : null}
    </div>
  );
}
