import { Keycap } from '@sp/ui/components';
import { Fragment } from 'react';

import styles from './controls.module.css';

/** A shortcut in the list that `?` opens (design 8.2). */
export interface Control {
  /** One key, a sequence of them, or keys that are pressed `together`. */
  keys: readonly string[];
  together?: true;
  does: string;
}

export interface ControlGroup {
  title: string;
  controls: readonly Control[];
}

/** Each key with what it does, grouped like a game's controls screen (design 8.2). */
export function ControlRows({ groups }: { groups: readonly ControlGroup[] }) {
  return (
    <div className={styles.controls} data-controls="">
      {groups.map(({ title, controls }) => (
        <section key={title}>
          <h3 className="t-eyebrow">{title}</h3>
          <dl
            // Two keys with a word between them, or a long one, need more room than a letter.
            data-wide={controls.some(({ keys }) => keys.length > 1 || (keys[0] ?? '').length > 3)}
          >
            {controls.map(({ keys, together, does }) => (
              <div key={does}>
                <dt className="t-body-sm">
                  {keys.map((key, at) => (
                    <Fragment key={key}>
                      {at > 0 ? <span>{together ? '+' : 'then'}</span> : null}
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
