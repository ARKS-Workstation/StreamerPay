'use client';

import { useEffect, useState, type ReactNode } from 'react';

import styles from './game-page.module.css';

/**
 * The bar along the bottom of a phone's screen (design 7.3): the price and what to do about it,
 * once the top of the page, which holds both, has scrolled away. It appears at once, since a price
 * never animates (6.3), and the page keeps room for it so it never covers what has the focus.
 */
export function GameBar({ heroId, children }: { heroId: string; children: ReactNode }) {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const hero = document.getElementById(heroId);
    if (!hero) return;
    const observer = new IntersectionObserver((entries) => {
      const hero = entries.at(-1);
      if (hero) setShown(!hero.isIntersecting && hero.boundingClientRect.bottom <= 0);
    });
    observer.observe(hero);
    return () => observer.disconnect();
  }, [heroId]);
  return (
    <aside className={styles.bar} aria-label="Price" hidden={!shown} data-game-bar="">
      {children}
    </aside>
  );
}
