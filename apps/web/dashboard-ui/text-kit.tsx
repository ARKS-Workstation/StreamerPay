'use client';

import type { TextKit } from '@sp/domain';
import { ButtonLink, CopyBlock, CopyField } from '@sp/ui/components';
import { Download } from 'lucide-react';
import type { ReactNode } from 'react';

import type { KitPicture, KitPictureFile } from '../lib/kit-files';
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

/** What to do with a picture, and the picture itself with the button that saves it. */
function Picture({
  part,
  name,
  note,
  alt,
  picture: { path, file, width, height },
  children,
}: {
  part: KitPicture;
  name: string;
  note: string;
  alt: string;
  picture: KitPictureFile;
  children?: ReactNode;
}) {
  return (
    <li className={styles.kitPart} data-kit={part}>
      <span className={styles.heading}>
        <span className="t-label">{name}</span>
        <span className={`t-body-sm ${styles.quiet}`}>{note}</span>
      </span>
      <div className={styles.kitPicture}>
        <picture className={styles.kitFrame}>
          <img src={path} alt={alt} width={width} height={height} loading="lazy" decoding="async" />
        </picture>
        <ButtonLink href={path} download={file} icon={Download}>
          {`Download ${part === 'panel' ? 'panel' : 'code card'}`}
        </ButtonLink>
        {children}
      </div>
    </li>
  );
}

/**
 * One game's kit (plan 9.9): the ready-made texts, each with where it goes and a button that copies
 * it, and the two pictures that have the code in them.
 */
export function TextKitParts({
  game,
  code,
  kit,
  pictures,
}: {
  game: string;
  code: string;
  kit: TextKit;
  pictures: Record<KitPicture, KitPictureFile>;
}) {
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
      <Picture
        part="panel"
        name="Twitch panel"
        note="On your channel’s About page, turn on “Edit panels” and add one with this picture."
        alt={`Panel for ${game} with code ${code}. ${kit.disclosure}`}
        picture={pictures.panel}
      >
        {/* Named as Twitch names the fields of a panel. */}
        <div className={styles.heading}>
          <span className="t-label">Image links to</span>
          <CopyField label={`Link for the ${game} panel`} value={kit.panelLink} />
        </div>
        <div className={styles.heading}>
          <span className="t-label">Description</span>
          <CopyBlock label={`Text for the ${game} panel`} value={kit.panel} />
        </div>
      </Picture>
      <Picture
        part="card"
        name="Code card for Shorts"
        note="Nobody can click a link in a Short, so your code has to be on screen. Lay the card over the upper middle of your video."
        alt={`Card with code ${code}. ${kit.disclosure}`}
        picture={pictures.card}
      />
    </ul>
  );
}
