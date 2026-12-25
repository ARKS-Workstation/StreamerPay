'use client';

import { useEffect, useRef } from 'react';

import styles from './console.module.css';

/**
 * What was just done, under the buttons that did it. `after` is what the page shows since then:
 * when the button that had the keyboard is gone from it, this line has its place.
 */
export function Said({ text, after }: { text: string; after: unknown }) {
  const line = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (text && document.activeElement === document.body) line.current?.focus();
  }, [text, after]);
  return (
    <p
      ref={line}
      role="status"
      tabIndex={-1}
      className={text ? `t-body-sm ${styles.said}` : 'sp-visually-hidden'}
    >
      {text}
    </p>
  );
}
