'use client';

import { Money, MoneyStateChip, useStreamerSafe } from '@sp/ui/components';

import type { Discreet, SaleRowView } from '../lib/money';
import styles from './money.module.css';

/**
 * The sales with a creator's code (plan 9.4, design 7.2 Sale list, Creator Terms 13.1): the game, the
 * day, where the money is, what they get, and why it is so. What took a sale back is a row of its
 * own. Nothing on it is about who bought (plan 10.6), and there is no price.
 */
export function SaleList({
  rows,
  label,
}: {
  rows: readonly SaleRowView[];
  /** What the list is called, for screen readers. */
  label: string;
}) {
  const { on } = useStreamerSafe();
  const read = ({ safe, full }: Discreet) => (on || full === null ? safe : full);
  // The roles stand because a stacked table loses them in some browsers.
  return (
    <table role="table" className={styles.sales} aria-label={label} data-sales="">
      <thead role="rowgroup">
        <tr role="row" className="t-label">
          <th role="columnheader" scope="col">
            Game
          </th>
          <th role="columnheader" scope="col" className={styles.day}>
            Date
          </th>
          <th role="columnheader" scope="col" className={styles.state}>
            State
          </th>
          <th role="columnheader" scope="col" className={styles.sum}>
            Amount
          </th>
          <th role="columnheader" scope="col" className={styles.note}>
            Note
          </th>
        </tr>
      </thead>
      <tbody role="rowgroup">
        {rows.map(({ game, day, state, meaning, cents, note }, at) => (
          <tr key={at} role="row" data-sale={state}>
            <td role="cell" className="t-body">
              <span className={styles.game}>
                <span className={styles.dot} data-game={game.slug} aria-hidden="true" />
                {game.title}
              </span>
            </td>
            <td role="cell" className={`t-body-sm ${styles.day}`}>
              {day}
            </td>
            <td role="cell" className={styles.state}>
              <MoneyStateChip state={state} explanation={read(meaning)} />
            </td>
            <td role="cell" className={styles.sum}>
              <span className={styles.amount}>
                <Money cents={cents} />
              </span>
            </td>
            <td role="cell" className={`t-body-sm ${styles.note}`}>
              {note ? read(note) : null}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
