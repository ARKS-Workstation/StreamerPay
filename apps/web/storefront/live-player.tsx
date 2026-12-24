'use client';

import { Button } from '@sp/ui/components';
import { Play } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import styles from './creator-page.module.css';

/**
 * Twitch's player, 16:9, behind "Play stream" (design 7.3). Nothing of Twitch's is asked for until
 * the button is pressed; then the player takes its place, at the same size, and the focus.
 */
export function LivePlayer({ src, title }: { src: string; title: string }) {
  const [playing, setPlaying] = useState(false);
  const player = useRef<HTMLIFrameElement>(null);
  useEffect(() => {
    if (playing) player.current?.focus();
  }, [playing]);

  return (
    <div className={styles.player} data-live-player={playing ? 'playing' : 'still'}>
      {playing ? (
        <iframe ref={player} src={src} title={title} allow="autoplay; fullscreen" />
      ) : (
        <Button size="lg" icon={Play} onClick={() => setPlaying(true)}>
          Play stream
        </Button>
      )}
    </div>
  );
}
