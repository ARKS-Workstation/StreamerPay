'use client';

import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';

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

const SaidContext = createContext<{ text: string; say: (text: string) => void }>({
  text: '',
  say: () => undefined,
});

/**
 * One such line for several parts of a page, some of which go once their work is done: it stays when they
 * do, and always holds the newest text. Each part says something with `useSay`, and `SaidHere` is where
 * it shows.
 */
export function SaidTogether({ children }: { children: ReactNode }) {
  const [text, say] = useState('');
  return <SaidContext value={useMemo(() => ({ text, say }), [text])}>{children}</SaidContext>;
}

export const useSay = () => useContext(SaidContext).say;

export function SaidHere({ after }: { after: unknown }) {
  return <Said text={useContext(SaidContext).text} after={after} />;
}
