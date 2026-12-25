'use client';

import { Money, useStreamerSafe } from '@sp/ui/components';

import type { HoldsView } from '../lib/money';
import styles from './dashboard.module.css';
import money from './money.module.css';

/**
 * What of a creator's money is on hold, why and since when (Creator Terms 27.3). It says things
 * about them that are not for their viewers, so streamer-safe mode leaves it out.
 */
export function HoldList({ holds }: { holds: HoldsView }) {
  const { on } = useStreamerSafe();
  if (on || !holds || holds.length === 0) return null;
  return (
    <section className={styles.section} aria-labelledby="on-hold" data-holds="">
      <h2 id="on-hold" className="t-h4">
        On hold
      </h2>
      <ul className={money.lines}>
        {holds.map(({ cents, text }) => (
          <li key={text}>
            <Money cents={cents} />
            <span className="t-body">{text}</span>
          </li>
        ))}
      </ul>
      <p className={`t-body-sm ${styles.quiet}`}>
        There’s nothing to do unless we email you. A hold isn’t a penalty: when it ends without a
        problem, the money goes out with your next payout.
      </p>
    </section>
  );
}
