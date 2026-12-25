import { Icon } from '@sp/ui/components';
import { CircleCheck } from 'lucide-react';
import type { ReactNode } from 'react';

import pageStyles from './dashboard.module.css';
import styles from './new-address.module.css';

export interface StepColumnProps {
  title: string;
  /** It is settled, and well: a check mark over the title. */
  done?: boolean;
  intro: ReactNode;
  children: ReactNode;
}

/** A page of Settings that does one thing (design 7.3): what is so, what it means, what to do next. */
export function StepColumn({ title, done = false, intro, children }: StepColumnProps) {
  return (
    <div className={pageStyles.page}>
      <div className={styles.column}>
        <div className={styles.intro}>
          {done ? (
            <Icon icon={CircleCheck} size={24} className={`sp-check-in ${styles.done}`} />
          ) : null}
          <h1 className="t-h2">{title}</h1>
          <p className={`t-body ${styles.quiet}`}>{intro}</p>
        </div>
        {children}
      </div>
    </div>
  );
}
