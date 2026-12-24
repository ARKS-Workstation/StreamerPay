import { terms } from '@sp/config';
import { isPreLaunch, listStoreGames } from '@sp/db';
import { gamePath } from '@sp/domain';
import { ButtonLink } from '@sp/ui/components';
import type { Metadata } from 'next';
import { headers } from 'next/headers';

import chrome from '../../chrome/chrome.module.css';
import { currentCode } from '../../lib/creator-code';
import { webSql } from '../../lib/db';
import { webPublicOrigin } from '../../lib/env';
import { GameCard } from '../../storefront/game-card';
import { moneyPitch } from '../../storefront/pitch';
import { storePrice } from '../../storefront/price';
import styles from '../../storefront/storefront.module.css';

export function generateMetadata(): Metadata {
  return {
    metadataBase: new URL(webPublicOrigin()),
    title: 'StreamerPay',
    description:
      'A horror game, a cozy platformer and a racer from one small studio, sold here with the streamers who play them.',
    alternates: { canonical: '/' },
  };
}

/**
 * The storefront home (design 7.3): one display line, a sub-line, the three game cards in a row
 * (one column on a phone), then the "For streamers" band with the money pitch (9.4) and its only
 * button, "Sign in with Twitch or YouTube", to `/join`. No carousel, no pop-up. The cards are the
 * `games` rows, so a new display name or a launch shows here at once, with the price a buyer's
 * creator code gives them; `#games` is the header's "Games" link.
 */
export default async function HomePage() {
  const [games, code] = await Promise.all([listStoreGames(webSql()), currentCode(await headers())]);
  return (
    <>
      <div className={`${chrome.container} ${styles.home}`}>
        <section className={styles.intro} aria-labelledby="home-title">
          <h1 id="home-title" className="t-display">
            Three games from one small studio.
          </h1>
          <p className={`t-body-lg ${styles.sub}`}>
            A horror game, a cozy platformer and a racer, sold here by the people who make them.
            Streamers who play them get a share of the sales they bring in.
          </p>
        </section>
        <section id="games" aria-labelledby="games-title">
          <h2 id="games-title" className="sp-visually-hidden">
            Games
          </h2>
          <ul className={styles.games}>
            {games.map((game) => (
              <li key={game.slug}>
                <GameCard
                  slug={game.slug}
                  href={gamePath(game.slug)}
                  title={game.title}
                  preLaunch={isPreLaunch(game)}
                  price={storePrice(game.listPriceCents, code && terms.code_discount_bps)}
                  platforms={game.platforms}
                  capsule={game.capsule}
                />
              </li>
            ))}
          </ul>
        </section>
      </div>
      <section className={styles.band} aria-labelledby="for-streamers">
        <div className={`${chrome.container} ${styles.bandInner}`}>
          <div className={styles.pitch}>
            <h2 id="for-streamers" className="t-h2">
              For streamers
            </h2>
            <p className="t-body-lg">{moneyPitch()}</p>
          </div>
          <ButtonLink variant="primary" size="lg" href="/join">
            Sign in with Twitch or YouTube
          </ButtonLink>
        </div>
      </section>
    </>
  );
}
