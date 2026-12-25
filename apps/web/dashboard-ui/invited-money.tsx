import { Money, MoneyStateChip } from '@sp/ui/components';

import type { InvitedView } from '../lib/money';
import styles from './dashboard.module.css';
import money from './money.module.css';

/**
 * What the streamers that a creator invited come to (plan 12.6, Creator Terms 36.18): how many signed
 * up and are active, and one total by state. Never a figure about one of them, nor one that moves
 * with the sales of the only one who has any: it says how that works whether it is so now or not.
 */
export function InvitedMoney({ invited }: { invited: InvitedView }) {
  const { signedUp, active, amounts, asOf } = invited;
  return (
    <div className={money.invited} data-invited="">
      <dl className={money.totals}>
        <div>
          <dt className={`t-body-sm ${styles.quiet}`}>Signed up</dt>
          <dd className="t-mono">{signedUp.toLocaleString('en-US')}</dd>
        </div>
        <div>
          <dt className={`t-body-sm ${styles.quiet}`}>Active</dt>
          <dd className="t-mono">{active.toLocaleString('en-US')}</dd>
        </div>
        {amounts.map(({ state, cents }) => (
          <div key={state} data-share={state}>
            <dt>
              <MoneyStateChip state={state} />
            </dt>
            <dd>
              <Money cents={cents} />
            </dd>
          </div>
        ))}
      </dl>
      <p className={`t-body-sm ${styles.quiet}`}>
        What they bring you is one total, never per streamer. While only one of them has sales, it
        moves once a month, when we prepare the payouts.
        {asOf ? ` This is how it stood on ${asOf}.` : null}
      </p>
    </div>
  );
}
