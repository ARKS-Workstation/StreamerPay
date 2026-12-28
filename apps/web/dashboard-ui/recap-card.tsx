'use client';

import { Money } from '@sp/ui/components';

import type { RecapView } from '../lib/recap';
import styles from './dashboard.module.css';
import recaps from './recap-card.module.css';

const average = (of: React.ReactNode) => (
  <span className={`t-body-sm ${styles.quiet}`}>your average: {of}</span>
);

/** What a stream or a video sold, and what that brings, each beside their average (9.10). */
export function RecapFigures({ recap, small = false }: { recap: RecapView; small?: boolean }) {
  const { text, sales, cents } = recap;
  return (
    <dl className={small ? recaps.line : recaps.figures}>
      <div>
        {/* The row says how many there are by now. */}
        <dt className={`t-body-sm ${styles.quiet}`}>{small ? 'Sales in its recap' : 'Sales'}</dt>
        <dd>
          <span className={small ? 't-mono' : 't-mono-lg'}>{sales.toLocaleString('en-US')}</span>
          {recap.average ? average(<span className="t-mono-sm">{recap.average.sales}</span>) : null}
        </dd>
      </div>
      <div>
        <dt className={`t-body-sm ${styles.quiet}`}>{text.money}</dt>
        <dd>
          <Money cents={cents} size={small ? 'mono' : 'mono-lg'} />
          {recap.average ? average(<Money cents={recap.average.cents} size="mono-sm" />) : null}
        </dd>
      </div>
    </dl>
  );
}

/**
 * The recap of the last stream or video (plan 9.10, design 7.2), on Home until the next stream: what
 * it sold beside their average, and how far that is to a payout. The text for a link that is missing
 * has a card of its own right above it.
 */
export function RecapCard({
  recap,
  payoutLine,
}: {
  recap: RecapView;
  /** How far it is to a payout. Null when there is nothing to say of it. */
  payoutLine: string | null;
}) {
  const { heading, text } = recap;
  return (
    <section
      className={recaps.card}
      aria-labelledby="recap"
      data-recap={text.nothing ? 'nothing' : 'sales'}
    >
      <h2 id="recap" className={`t-h4 ${recaps.heading}`}>
        <bdi>{heading}</bdi>
      </h2>
      {text.nothing ? <p className="t-body">{text.nothing}</p> : <RecapFigures recap={recap} />}
      {text.notes.map((note) => (
        <p key={note} className={`t-body-sm ${styles.quiet}`}>
          {note}
        </p>
      ))}
      {payoutLine === null ? null : (
        <p className={`t-body ${recaps.payout}`} data-recap-payout="">
          {payoutLine}
        </p>
      )}
    </section>
  );
}
