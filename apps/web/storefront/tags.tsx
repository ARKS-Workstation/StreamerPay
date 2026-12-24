import styles from './storefront.module.css';

/** "Coming soon" in the game's own colour (design 3.3, 7.2), on a card and on the game's page. */
export function ComingSoon() {
  return <span className={`t-body-sm ${styles.soon}`}>Coming soon</span>;
}

/** What kind of game it is, in the game's own colour (design 3.3). */
export function GenreTag({ genre }: { genre: string }) {
  return <span className={`t-body-sm ${styles.genre}`}>{genre}</span>;
}
