import Link from 'next/link';

import { helpValue, helpValues } from '../lib/help';
import { LEGAL_PLACES } from '../lib/legal';
import styles from './help.module.css';

/** The way to a person, at the end of every help page and search. */
export function WriteToUs() {
  return (
    <aside className={styles.person} aria-labelledby="write-to-us">
      <h2 id="write-to-us" className="t-h3">
        Didn’t find it?
      </h2>
      <p className="t-body">
        <Link href={LEGAL_PLACES.contact.path}>Write to us</Link>. A person reads it, and we aim to
        answer within {helpValue(helpValues(), 'support.answer')}.
      </p>
    </aside>
  );
}
