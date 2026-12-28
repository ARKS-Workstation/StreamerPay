'use client';

import { ButtonLink, Icon, IconButton } from '@sp/ui/components';
import { PhoneCall, X } from 'lucide-react';
import { useState } from 'react';

import styles from './dashboard.module.css';
import { saveSetting } from './save-setting';

/**
 * The offer of a call with a founder (plan 9.1, T35, P35; design 7.2 Optional-call card), for a few
 * creators and optional for them, too. Once it is closed it does not come back. If that could not be
 * saved, it is there again on the next visit, which harms nobody.
 */
export function CallCard({ url }: { url: string }) {
  const [closed, setClosed] = useState(false);
  if (closed) return null;
  const close = () => {
    setClosed(true);
    void saveSetting({ setting: 'callOffer', on: false });
  };
  return (
    <section
      className={`${styles.card} ${styles.closable}`}
      aria-labelledby="call"
      data-call-card=""
    >
      <span className={styles.tile} aria-hidden="true">
        <Icon icon={PhoneCall} />
      </span>
      <div className={styles.cardText}>
        <h2 id="call" className="t-h4">
          Want to talk?
        </h2>
        <p className={`t-body ${styles.quiet}`}>
          Ask one of us anything about the games, your link or your money. It’s optional, and your
          account works the same without it.
        </p>
      </div>
      <IconButton icon={X} label="Close this offer" size="sm" onClick={close} />
      <div className={styles.cardBody}>
        <div>
          <ButtonLink href={url}>Book a 15-20 minute call</ButtonLink>
        </div>
      </div>
    </section>
  );
}
