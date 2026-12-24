import type { TextKit } from '@sp/domain';
import { CopyBlock } from '@sp/ui/components';

import styles from './dashboard.module.css';

const PARTS = [
  { part: 'title', name: 'Title', note: 'For a stream or a video.' },
  {
    part: 'description',
    name: 'YouTube description',
    note: 'Put it at the top, where people see it without opening more.',
  },
  { part: 'comment', name: 'Pinned comment', note: 'For the first comment under your video.' },
  {
    part: 'disclosure',
    name: 'Commission line',
    note: 'Say it on stream too, and write it wherever you put your code.',
  },
] as const;

/** One game's ready-made texts (plan 9.9), each with where it goes and a button that copies it. */
export function TextKitParts({ game, kit }: { game: string; kit: TextKit }) {
  return (
    <ul className={styles.links}>
      {PARTS.map(({ part, name, note }) => (
        <li key={part} className={styles.kitPart} data-kit={part}>
          <span className={styles.heading}>
            <span className="t-label">{name}</span>
            <span className={`t-body-sm ${styles.quiet}`}>{note}</span>
          </span>
          <CopyBlock label={`${name} for ${game}`} value={kit[part]} />
        </li>
      ))}
    </ul>
  );
}
