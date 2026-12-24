import { Keycap } from '@sp/ui/components';
import { Fragment } from 'react';

import { DASHBOARD_NAV } from '../chrome/nav';
import { gameKey } from './places';
import styles from './shortcuts.module.css';

interface Control {
  /** One key, or a sequence of them. */
  keys: readonly string[];
  does: string;
}

/** Every dashboard shortcut, grouped as a game's controls screen groups them (design 8.2). */
export function dashboardControls(
  games: readonly string[],
): readonly { title: string; controls: readonly Control[] }[] {
  return [
    {
      title: 'Copy',
      controls: [
        { keys: ['c'], does: 'Your code' },
        ...games.flatMap((title, at) => {
          const key = gameKey(at);
          return key ? [{ keys: [key], does: `${title} link` }] : [];
        }),
      ],
    },
    {
      title: 'Go to',
      controls: DASHBOARD_NAV.flatMap(({ goKey, label }) =>
        goKey ? [{ keys: ['g', goKey], does: label }] : [],
      ),
    },
    {
      title: 'Do',
      controls: [
        { keys: ['t'], does: 'Make a tagged link' },
        {
          keys: ['s'],
          does: 'Streamer-safe on or off. While you’re live, hold it to turn it off.',
        },
        { keys: ['?'], does: 'Show these controls' },
        { keys: ['Esc'], does: 'Close a dialog or a menu' },
      ],
    },
  ];
}

/** The list `?` opens: each key with what it does, like a game's controls screen (design 8.2). */
export function ControlsList({ games }: { games: readonly string[] }) {
  return (
    <div className={styles.controls} data-controls="">
      {dashboardControls(games).map(({ title, controls }) => (
        <section key={title}>
          <h3 className="t-eyebrow">{title}</h3>
          <dl data-sequences={controls.some(({ keys }) => keys.length > 1)}>
            {controls.map(({ keys, does }) => (
              <div key={does}>
                <dt className="t-body-sm">
                  {keys.map((key, at) => (
                    <Fragment key={key}>
                      {at > 0 ? <span>then</span> : null}
                      <Keycap>{key}</Keycap>
                    </Fragment>
                  ))}
                </dt>
                <dd className="t-body">{does}</dd>
              </div>
            ))}
          </dl>
        </section>
      ))}
    </div>
  );
}
