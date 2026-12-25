'use client';

import { Button, SelectField, StatusChip } from '@sp/ui/components';
import { Clock, FlaskConical, Store } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import type { LaunchRow } from '../lib/launch-view';
import styles from './console.module.css';
import { FormDialog } from './form-dialog';
import copies from './free-copies.module.css';
import { confirmedRequest } from './passkey-client';

const STATE = {
  announced: { tone: 'info', label: 'Announced', icon: Clock },
  playtest: { tone: 'success', label: 'Playtest open', icon: FlaskConical },
  on_sale: { tone: 'success', label: 'On sale', icon: Store },
} as const;

/** What a launch does to the leads: how many get E3 at once, or that no wording of it is approved. */
export type LeadsAtLaunch = number | 'no_wording';

const many = (n: number, one: string, more = `${one}s`) =>
  n === 1 ? `1 ${one}` : `${n.toLocaleString('en-US')} ${more}`;

/** Each game in the store, and a founder's button that puts it on sale (plan 15 Launch gate). */
export function LaunchList({
  games,
  hours,
  usualHours,
  leads,
  leadsAnHour,
}: {
  games: readonly LaunchRow[];
  /** Over how many hours the emails can be spread. */
  hours: readonly number[];
  usualHours: number;
  leads: LeadsAtLaunch;
  leadsAnHour: number;
}) {
  return (
    <ul className={copies.list}>
      {games.map((game) => (
        <li key={game.slug}>
          <LaunchCard {...{ game, hours, usualHours, leads, leadsAnHour }} />
        </li>
      ))}
    </ul>
  );
}

function LaunchCard({
  game,
  hours,
  usualHours,
  leads,
  leadsAnHour,
}: {
  game: LaunchRow;
  hours: readonly number[];
  usualHours: number;
  leads: LeadsAtLaunch;
  leadsAnHour: number;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const [asking, setAsking] = useState(false);
  const [done, setDone] = useState(false);
  const titleId = `launch-${game.slug}`;
  const { launch } = game;
  // Its button goes away with it, so the keyboard goes to the card.
  useEffect(() => {
    if (done && launch) heading.current?.focus();
  }, [done, launch]);
  return (
    <section className={styles.entry} aria-labelledby={titleId} data-launch={game.slug}>
      <div className={copies.header}>
        <div className={copies.heading}>
          <h2 className="t-h4" id={titleId} ref={heading} tabIndex={-1}>
            {game.title}
          </h2>
          <StatusChip {...STATE[game.status]} />
        </div>
        {game.status === 'on_sale' ? null : (
          <Button
            size="sm"
            aria-label={`Put on sale: ${game.title}`}
            onClick={() => setAsking(true)}
            {...(game.missing ? { disabledReason: game.missing } : {})}
          >
            Put on sale
          </Button>
        )}
      </div>
      <dl className={`t-body ${styles.facts}`}>
        <dt>Price</dt>
        <dd data-count="">{game.price}</dd>
        {launch ? (
          <>
            <dt>On sale since</dt>
            <dd data-when="">{launch.since}</dd>
            <dt>Launch emails</dt>
            <dd data-count="">
              {launch.told}
              {launch.waiting ? ` (${launch.waiting})` : null}
            </dd>
            <dt>Leads told</dt>
            <dd data-count="">{launch.leads}</dd>
          </>
        ) : (
          <>
            <dt>On its notify-me list</dt>
            <dd data-count="">{game.listed}</dd>
          </>
        )}
      </dl>
      {game.notes.map((note) => (
        <p key={note} className={`t-body-sm ${styles.muted}`}>
          {note}
        </p>
      ))}
      <span className="sp-visually-hidden" role="status">
        {done && launch ? `${game.title} is on sale.` : ''}
      </span>
      {asking ? (
        <FormDialog
          title={`Put ${game.title} on sale?`}
          description={whatHappens(game, leads, leadsAnHour)}
          submitLabel="Put on sale"
          fields={['mailHours']}
          read={(data) => ({
            path: `/console/api/games/${encodeURIComponent(game.slug)}/launch`,
            body: { mailHours: Number(data.get('mailHours')), priceCents: game.priceCents },
          })}
          about={{}}
          send={confirmedRequest}
          onClose={() => setAsking(false)}
          onDone={() => setDone(true)}
        >
          {() => (
            <SelectField
              label="Spread the launch emails over"
              name="mailHours"
              help="At an even pace, and 100 an hour at least. A calm pace keeps them out of spam folders."
              defaultValue={String(usualHours)}
              options={hours.map((value) => ({
                value: String(value),
                label: value % 24 === 0 && value > 24 ? `${value / 24} days` : `${value} hours`,
              }))}
            />
          )}
        </FormDialog>
      ) : null}
    </section>
  );
}

/** What a founder sets going, in words that they can check. */
function whatHappens(game: LaunchRow, leads: LeadsAtLaunch, leadsAnHour: number): string {
  const { price, listed, playtestCopies, status } = game;
  return [
    `From now on anybody can buy it for ${price}. You can’t undo that here.`,
    ...(status === 'playtest'
      ? [
          playtestCopies === 0
            ? 'Its playtest ends.'
            : `Its playtest ends, and with it ${many(playtestCopies, 'playtest copy', 'playtest copies')}.`,
        ]
      : []),
    listed === 0
      ? 'Nobody asked to hear of it, so no launch email goes out.'
      : `${many(listed, 'person', 'people')} asked to hear of it and ${listed === 1 ? 'gets' : 'get'} one email.`,
    leads === 'no_wording'
      ? 'Leads hear nothing until you approve a wording of E3 for a launch.'
      : leads === 0
        ? 'Leads get E3 about it once they have had E1 and E2.'
        : `${many(leads, 'lead')} who had E1 and E2 ${leads === 1 ? 'gets' : 'get'} E3 about it, ${leadsAnHour} an hour at most.`,
  ].join(' ');
}
