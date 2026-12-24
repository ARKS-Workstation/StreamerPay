import type { GamePicture } from '@sp/db';
import { PlatformMark, type GamePlatform } from '@sp/ui/components';

import { assetUrl } from '../lib/assets';
import { Picture } from './picture';
import { Price, type StorePrice } from './price';
import styles from './storefront.module.css';
import { ComingSoon } from './tags';

/** A game as a store card shows it. */
export interface GameCardProps {
  slug: string;
  /** Its page, or a streamer's link to it. */
  href: string;
  title: string;
  /** Before launch: "Coming soon" and "Notify me" in place of the price. */
  preLaunch: boolean;
  /** What it costs this buyer, with their creator code when they have one. */
  price: StorePrice;
  platforms: readonly GamePlatform[];
  /** The 3:4 capsule, title included; none until the key art arrives. */
  capsule?: GamePicture | null;
}

/**
 * The store's game card (design 7.2 Game card): a 3:4 capsule, the name in `h3`, the price in
 * `mono`, after the struck list price when the buyer has a creator code (or, before launch, a
 * "Coming soon" chip in the game's colour and "Notify me"), and the platform marks at 16px. The
 * whole card is one link to the game page, so the focus ring wraps it, and it lifts under a
 * pointer. Until the key art arrives (M1a.40) the capsule is a quiet placeholder: the title over a
 * 2px rule in the game's colour (design 3.3).
 *
 * A plain link, not the router's: a game's page may load its trailer and the bot check from
 * elsewhere, which only the policy it is itself opened with allows (proxy.ts).
 */
export function GameCard({
  slug,
  href,
  title,
  preLaunch,
  price,
  platforms,
  capsule,
}: GameCardProps) {
  return (
    <a href={href} className={`${styles.card} sp-lift`} data-game={slug}>
      {capsule && assetUrl(capsule.file) ? (
        // The name is right below, so the picture is decoration here (design 11).
        <div className={styles.capsule}>
          <Picture
            picture={{ ...capsule, alt: '' }}
            width={1200}
            height={1600}
            sizes="(min-width: 1024px) 384px, (min-width: 768px) 33vw, 100vw"
            className={styles.capsuleArt}
          />
        </div>
      ) : (
        <div className={styles.capsule} aria-hidden="true" data-placeholder="">
          <span className={`t-h2 ${styles.capsuleTitle}`}>{title}</span>
        </div>
      )}
      <div className={styles.body}>
        <h3 className={`t-h3 ${styles.name}`}>{title}</h3>
        {preLaunch ? (
          <p className={styles.line}>
            <ComingSoon />
            <span className={`t-body-sm ${styles.notify}`}>Notify me</span>
          </p>
        ) : (
          <p className={styles.line}>
            <Price price={price} size="t-mono" />
          </p>
        )}
        <p className={styles.platforms}>
          {platforms.map((platform) => (
            <PlatformMark key={platform} platform={platform} />
          ))}
        </p>
      </div>
    </a>
  );
}
