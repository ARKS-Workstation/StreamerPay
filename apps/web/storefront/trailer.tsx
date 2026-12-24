'use client';

import { Button } from '@sp/ui/components';
import { Play, RotateCcw } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';

import styles from './game-page.module.css';

/**
 * A game's trailer (design 5.6, 7.2, 7.3): a still with "Play trailer", and for a game that needs
 * one the content notice over it. Nothing of the video is fetched, and nothing plays, until the
 * button is pressed; then it starts with its controls and captions, and takes the focus.
 */
export function Trailer({
  src,
  captions,
  label,
  still,
  notice,
}: {
  src: string;
  /** The WebVTT captions' address (design 11: trailers have captions). */
  captions: string;
  /** What the video is, for assistive tech ("Trailer for Horror game"). */
  label: string;
  /** The still shown before it plays. */
  still: ReactNode;
  /** The content notice, for a game that has one. */
  notice?: ReactNode;
}) {
  const [state, setState] = useState<'still' | 'playing' | 'failed'>('still');
  const video = useRef<HTMLVideoElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    // Whichever has replaced the other takes the focus, so the keyboard never loses its place.
    if (state === 'playing') {
      video.current?.focus();
      // Pressed by hand, so the browser allows it; refused anyway, the controls are there.
      video.current?.play().catch(() => undefined);
    }
    if (state === 'failed') button.current?.focus();
  }, [state]);

  if (state === 'playing') {
    return (
      <video
        ref={video}
        className={styles.trailer}
        src={src}
        aria-label={label}
        controls
        playsInline
        preload="auto"
        // Captions from another origin load only with CORS.
        crossOrigin="anonymous"
        onError={() => setState('failed')}
        data-trailer="playing"
      >
        <track kind="captions" src={captions} srcLang="en" label="English" default />
      </video>
    );
  }
  return (
    <div className={styles.trailer} data-trailer={state}>
      {still}
      <div className={styles.trailerFront}>
        {notice}
        {state === 'failed' ? (
          <p role="alert" className={`t-body-sm ${styles.notice}`}>
            The trailer didn’t load. Check your connection and try again.
          </p>
        ) : null}
        <Button
          ref={button}
          size="lg"
          icon={state === 'failed' ? RotateCcw : Play}
          onClick={() => setState('playing')}
        >
          {state === 'failed' ? 'Try again' : 'Play trailer'}
        </Button>
      </div>
    </div>
  );
}
