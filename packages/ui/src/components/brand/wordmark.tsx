import styles from './wordmark.module.css';

/**
 * The wordmark (design 2.2): "StreamerPay" in Familjen Grotesk 700, tracking -0.01em, with the
 * brand pixel before it, a yellow square the height of the cap height. Live text, so it reads as
 * the name; the pixel is decorative. Provisional until a logo is commissioned.
 */
export function Wordmark({ size = 'md' }: { size?: 'sm' | 'md' }) {
  return (
    <span className={`${styles.wordmark} ${styles[size]}`} data-wordmark="">
      <span className={styles.pixel} aria-hidden="true" />
      StreamerPay
    </span>
  );
}
