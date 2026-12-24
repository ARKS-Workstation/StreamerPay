import type { CreatorPageVideo } from '@sp/db';
import { Icon } from '@sp/ui/components';
import { formatDate, type DateContext } from '@sp/ui/format';
import { ArrowUpRight } from 'lucide-react';

import page from './creator-page.module.css';
import styles from './storefront.module.css';

/**
 * A streamer's video (plan 9.9): one link to its page on YouTube, in the dress of the game cards
 * above it, which it lines up with. Its picture comes through our own address, and whatever title
 * it has takes two lines at most.
 */
export function VideoCard({
  video: { url, title, game, publishedAt },
  picture,
  dates,
}: {
  video: CreatorPageVideo;
  picture: string;
  /** How the reader reads dates. */
  dates: DateContext;
}) {
  return (
    <a href={url} className={`${styles.card} ${page.videoCard} sp-lift`} data-video="">
      <picture className={page.still}>
        <img src={picture} alt="" width={480} height={360} loading="lazy" decoding="async" />
      </picture>
      <div className={styles.body}>
        <h3 className={`t-h3 ${page.videoTitle}`}>
          <bdi>{title ?? 'Untitled video'}</bdi>
        </h3>
        <p className={`t-body-sm ${page.videoFacts}`}>
          {game ? <span>{game}</span> : null}{' '}
          {publishedAt ? (
            <time dateTime={publishedAt.toISOString()}>{formatDate(publishedAt, dates)}</time>
          ) : null}{' '}
          <span className={page.onYouTube}>
            YouTube
            <Icon icon={ArrowUpRight} size={16} />
          </span>
        </p>
      </div>
    </a>
  );
}
