import type { YouTubeState } from '@sp/db';
import { ButtonLink, Icon } from '@sp/ui/components';
import { MonitorPlay } from 'lucide-react';

import { CHANNEL_CHECK_PATH } from '../lib/join';
import styles from './dashboard.module.css';

/**
 * Tells a creator that their YouTube channel is no longer connected: YouTube had told us nothing
 * of it for 28 days, and what it says may not be kept for longer than 30 (plan 10.2, the worker's
 * `retention` job). It says what that changes and what it does not, and leads back to the check.
 */
export function YouTubeDropped({ youtube }: { youtube: YouTubeState }) {
  if (!youtube.dropped) return null;
  return (
    <section className={styles.card} aria-labelledby="youtube-dropped" data-youtube-dropped="">
      <span className={styles.tile} aria-hidden="true">
        <Icon icon={MonitorPlay} />
      </span>
      <div className={styles.cardText}>
        <h2 id="youtube-dropped" className="t-h4">
          {youtube.connected
            ? 'One of your YouTube channels isn’t connected anymore'
            : 'Your YouTube channel isn’t connected anymore'}
        </h2>
        <p className={`t-body ${styles.quiet}`}>
          YouTube told us nothing about it for four weeks, so we had to delete what we stored. Your
          code, your links and your money are as they were. Connect it again, and we see your videos
          there.
        </p>
      </div>
      <div className={styles.cardBody}>
        <div>
          <ButtonLink href={CHANNEL_CHECK_PATH}>Connect it again</ButtonLink>
        </div>
      </div>
    </section>
  );
}
