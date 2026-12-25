'use client';

import { useStreamerSafe } from '@sp/ui/components';

import type { OwnPurchasesView } from '../lib/money';
import styles from './dashboard.module.css';
import money from './money.module.css';

/**
 * How many orders with a creator's code count as their own purchase, by game and month (Creator Terms
 * 8.4, 13.1), and where to write if one was not theirs (28.1). It is between us and them, so
 * streamer-safe mode leaves it out. What it was that told us is never said: that is about whoever
 * bought.
 */
export function OwnPurchases({
  own,
  contact,
}: {
  own: readonly OwnPurchasesView[] | null;
  contact: string;
}) {
  const { on } = useStreamerSafe();
  if (on || !own || own.length === 0) return null;
  return (
    <section className={styles.section} aria-labelledby="own-purchases" data-own-purchases="">
      <div className={styles.heading}>
        <h2 id="own-purchases" className="t-h4">
          Your own purchases
        </h2>
        <p className={`t-body ${styles.quiet}`}>
          These orders with your code count as your own, and your own pay no commission. If one of
          them wasn’t yours, write to <a href={`mailto:${contact}`}>{contact}</a> and a person looks
          at it again.
        </p>
      </div>
      <ul className={money.lines}>
        {own.map(({ game, month, orders }) => (
          <li key={`${game.slug} ${month}`} className="t-body">
            <span className={styles.linkName}>
              <span className={styles.dot} data-game={game.slug} aria-hidden="true" />
              {game.title}
            </span>
            <span className={styles.quiet}>{month}</span>
            <span>
              {orders} {orders === 1 ? 'order' : 'orders'}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
