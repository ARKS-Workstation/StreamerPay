import type { LiveSeller } from '@sp/db';
import type { StoreLinks } from '@sp/domain';
import { Avatar, Icon, LiveIndicator } from '@sp/ui/components';
import { ArrowUpRight } from 'lucide-react';

import styles from './live-now.module.css';

const PLATFORM = { twitch: 'Twitch', youtube: 'YouTube' } as const;

/**
 * Who is live with a game now, among the streamers who sell it well and asked to be shown (plan
 * 9.11, design 7.3). Each leads to their channel, and to nothing of ours: their code is never
 * applied from here. Without anybody there is no strip.
 */
export function LiveNow({
  sellers,
  links,
}: {
  sellers: readonly LiveSeller[];
  links: Pick<StoreLinks, 'creatorAvatar'>;
}) {
  if (sellers.length === 0) return null;
  return (
    <section className={styles.strip} aria-labelledby="live-now-title" data-live-now="">
      <h2 id="live-now-title" className="t-h2">
        Live now
      </h2>
      <ul className={styles.sellers}>
        {sellers.map(({ handle, name, platform, url, hasPicture }) => (
          <li key={handle}>
            <a href={url} className={`${styles.seller} sp-lift`}>
              <Avatar
                name={name}
                size={48}
                {...(hasPicture ? { src: links.creatorAvatar(handle) } : {})}
              />
              <span className={styles.who}>
                <span className={`t-label ${styles.name}`}>
                  <bdi>{name}</bdi>
                </span>
                <span className={`t-body-sm ${styles.where}`}>
                  <LiveIndicator /> on {PLATFORM[platform]}
                </span>
              </span>
              <Icon icon={ArrowUpRight} size={16} className={styles.away} />
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}
