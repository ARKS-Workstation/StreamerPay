import styles from './chrome.module.css';

/** The id of every layout's `<main>`, which the skip link jumps to. */
export const MAIN_ID = 'main';

/**
 * The first thing a keyboard reaches on every page (WCAG 2.4.1): hidden until focused, then it
 * shows at the top left and jumps past the header to the page's content.
 */
export function SkipLink() {
  return (
    <a href={`#${MAIN_ID}`} className={`t-body ${styles.skipLink}`}>
      Skip to content
    </a>
  );
}
