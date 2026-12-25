'use client';

import { Skeleton } from '@sp/ui/components';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';

import type { StandingAnswer } from '../lib/thank-you';
import styles from './checkout.module.css';

/** How long a payment usually takes to be confirmed at most (Buyer Terms 7.6). */
const USUALLY_MS = 60_000;
/** How often the page asks until then, and after that. */
const OFTEN_MS = 2_000;
const RARELY_MS = 15_000;

/**
 * The page while the money is not confirmed yet (design 7.2 Order status): it asks how the order
 * stands, and shows the page anew once there is news. After a minute it says that nobody has to wait
 * here. It goes on asking all the same.
 */
export function Confirming({ ask }: { ask: string }) {
  const router = useRouter();
  const [long, setLong] = useState(false);

  useEffect(() => {
    const began = Date.now();
    let timer: ReturnType<typeof setTimeout>;
    let left = false;
    const look = async () => {
      let news = false;
      try {
        const response = await fetch(ask, { method: 'POST', credentials: 'same-origin' });
        const { state } = (await response.json()) as Partial<StandingAnswer>;
        news = state !== 'confirming';
      } catch {
        // No answer is no news. It asks again.
      }
      if (left) return;
      if (news) router.refresh();
      const isLong = Date.now() - began >= USUALLY_MS;
      setLong(isLong);
      timer = setTimeout(() => void look(), isLong ? RARELY_MS : OFTEN_MS);
    };
    timer = setTimeout(() => void look(), OFTEN_MS);
    return () => {
      left = true;
      clearTimeout(timer);
    };
  }, [ask, router]);

  return (
    <section
      className={styles.step}
      aria-labelledby="checkout-title"
      aria-busy={long ? undefined : true}
      data-checkout-step={long ? 'still-confirming' : 'confirming'}
    >
      <h1 id="checkout-title" className="t-h2">
        {long ? 'Still confirming.' : 'Confirming your payment…'}
      </h1>
      <p className={`t-body ${styles.quiet}`}>
        {long
          ? 'We’ll email you the moment it’s done. Nothing else to do.'
          : 'This takes a few seconds. You don’t need to pay again.'}
      </p>
      {long ? null : (
        <div className={styles.waiting} aria-hidden="true">
          <Skeleton className={styles.waitingButton} />
          <Skeleton className={styles.waitingLine} />
          <Skeleton className={styles.waitingLine} />
        </div>
      )}
      <noscript>
        <meta httpEquiv="refresh" content="5" />
      </noscript>
    </section>
  );
}
