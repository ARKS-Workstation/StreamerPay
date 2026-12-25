import {
  CONFIRM_LINK_SECONDS,
  PRICE_TAX_BEHAVIOR,
  terms as storeTerms,
  type GameTerms,
} from '@sp/config';
import { isPreLaunch, type LiveSeller, type StoreGamePage } from '@sp/db';
import type { StoreLinks } from '@sp/domain';
import { formatPlaytime, formatShare } from '@sp/emails';
import { ButtonLink, PlatformMark } from '@sp/ui/components';
import type { ReactNode } from 'react';

import chrome from '../chrome/chrome.module.css';
import { assetUrl } from '../lib/assets';
import type { BotCheckWidget } from '../lib/bot-check';
import type { PageCode } from '../lib/creator-code';
import type { Offer } from '../lib/sales';
import { Buy, BuyInBar, InLibrary } from './buy';
import { ContentNotice } from './content-notice';
import { CreatorCode } from './creator-code';
import { GameBar } from './game-bar';
import styles from './game-page.module.css';
import { LiveNow } from './live-now';
import { NotifyForm } from './notify-form';
import { NOTIFY_FIELD_ID } from './notify-me';
import { Picture } from './picture';
import { Price, storePrice } from './price';
import { PriceBlock } from './price-block';
import { PLATFORM_NAME, Requirements } from './requirements';
import { ComingSoon, GenreTag } from './tags';
import { Trailer } from './trailer';

const HERO_ID = 'game';

/** The change-of-mind rule in one line (T22, design 7.3), from the game's own terms. */
export const refundRule = (
  terms: Pick<GameTerms, 'refund_window_days' | 'refund_max_play_minutes'>,
): string =>
  `Refund within ${terms.refund_window_days} days if you’ve played under ${formatPlaytime(terms.refund_max_play_minutes)}.`;

/** One part of the page under the hero: its name on the left, what it says on the right. */
function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section className={styles.section} aria-labelledby={id}>
      <h2 id={id} className="t-h2">
        {title}
      </h2>
      <div className={styles.content}>{children}</div>
    </section>
  );
}

/**
 * The trailer and the screenshots (design 5.6, 7.3), as wide as the page. Before launch a game
 * whose pictures are not here yet says so in one line; afterwards it says nothing.
 */
function Media({ game }: { game: StoreGamePage }) {
  const screenshots = game.screenshots.filter((shot) => assetUrl(shot.file));
  const trailer = game.trailer;
  const video = trailer && assetUrl(trailer.file);
  const captions = trailer && assetUrl(trailer.captions);
  if (!video && screenshots.length === 0) {
    return isPreLaunch(game) ? (
      <Section id="media-title" title="Screenshots">
        <p className="t-body-lg">On their way. You’ll see them here before launch.</p>
      </Section>
    ) : null;
  }
  return (
    <section className={styles.media} aria-labelledby="media-title">
      <h2 id="media-title" className="sp-visually-hidden">
        {video ? 'Trailer and screenshots' : 'Screenshots'}
      </h2>
      {trailer && video && captions ? (
        <Trailer
          src={video}
          captions={captions}
          label={`Trailer for ${game.title}`}
          still={
            <Picture
              picture={{ file: trailer.poster, alt: trailer.alt }}
              width={1920}
              height={1080}
              sizes="(min-width: 1296px) 1200px, 100vw"
              className={styles.fill}
            />
          }
          notice={<ContentNotice descriptors={game.contentDescriptors} />}
        />
      ) : null}
      {screenshots.length > 0 ? (
        <ul className={styles.screenshots}>
          {screenshots.map((shot) => (
            <li key={shot.file}>
              <Picture
                picture={shot}
                width={1920}
                height={1080}
                sizes="(min-width: 768px) 600px, 100vw"
                className={styles.fill}
              />
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

/**
 * The body of a game's page (design 7.3), in the blueprint's order: the hero (key art over the
 * game's wash, title, pitch, the content notice, price, and the Buy button, or the notify-me form
 * until it launches), screenshots and the trailer, who is live with it, a few feature lines, system requirements,
 * platforms, the refund rule and the studio's credit; on a phone the price stays in reach in a bar
 * once the hero has scrolled away. Whoever bought the game sees where it is instead of a way to buy
 * it. The page knows the game, its reader and the links it is given, and never names the site or
 * its address.
 */
export function GamePage({
  game,
  terms,
  code,
  offer,
  live,
  notify,
  links,
}: {
  game: StoreGamePage;
  terms: GameTerms;
  code: PageCode;
  /** Whether its reader can buy it, or has it; null until it launches. */
  offer: Offer | null;
  /** The proven sellers who are live with it now (plan 9.11). */
  live: readonly LiveSeller[];
  /** The notify-me form: its bot check, and whether it has to be sent again. */
  notify: { botCheck: BotCheckWidget | null; again: boolean };
  links: StoreLinks;
}) {
  const preLaunch = isPreLaunch(game);
  const retired = game.status === 'retired';
  const bought = offer?.copy === 'bought' || offer?.copy === 'ended';
  const discount = code.applied && !bought ? storeTerms.code_discount_bps : null;
  const price = storePrice(game.listPriceCents, discount);
  return (
    <article data-game={game.slug}>
      <section id={HERO_ID} className={styles.hero} aria-labelledby="game-title">
        <div className={`${chrome.container} ${styles.heroInner}`}>
          <div className={styles.art} data-key-art="">
            {game.keyArt && assetUrl(game.keyArt.file) ? (
              <Picture
                picture={game.keyArt}
                width={3840}
                height={2160}
                // On a phone the 4:5 crop shows a picture 2.2 times as wide as the screen; asking
                // for 1.5 keeps it sharp without the heaviest file.
                sizes="(min-width: 1296px) 1200px, (min-width: 768px) 100vw, 150vw"
                first
                className={styles.artPicture}
              />
            ) : (
              <div className={styles.artPlaceholder} aria-hidden="true" data-placeholder="" />
            )}
          </div>
          <div className={styles.about}>
            <p className={styles.tags}>
              {game.genres.map((genre) => (
                <GenreTag key={genre} genre={genre} />
              ))}
              {preLaunch ? <ComingSoon /> : null}
            </p>
            <h1 id="game-title" className={`t-display-xl ${styles.title}`}>
              {game.title}
            </h1>
            {game.pitch ? <p className={`t-body-lg ${styles.pitch}`}>{game.pitch}</p> : null}
            <ContentNotice descriptors={game.contentDescriptors} />
          </div>
          <div className={styles.buy} data-offer="">
            {retired ? (
              <>
                <p className="t-body-lg">This game is no longer on sale.</p>
                {offer?.copy ? (
                  <InLibrary links={links} />
                ) : (
                  <ButtonLink href={links.games} size="lg">
                    See our games
                  </ButtonLink>
                )}
              </>
            ) : (
              <>
                <PriceBlock
                  price={price}
                  tax={PRICE_TAX_BEHAVIOR}
                  provisional={preLaunch && terms.price_is_placeholder}
                >
                  {bought ? null : (
                    <CreatorCode
                      slug={game.slug}
                      code={code}
                      off={formatShare(storeTerms.code_discount_bps)}
                      links={links}
                    />
                  )}
                </PriceBlock>
                {offer ? (
                  <Buy slug={game.slug} toPay={price.toPay} offer={offer} links={links} />
                ) : null}
                {preLaunch ? (
                  <NotifyForm
                    slug={game.slug}
                    title={game.title}
                    action={links.notify}
                    privacy={links.privacy}
                    botCheck={notify.botCheck}
                    again={notify.again}
                    linkHours={CONFIRM_LINK_SECONDS / 3600}
                  />
                ) : null}
              </>
            )}
          </div>
        </div>
      </section>
      <div className={`${chrome.container} ${styles.sections}`}>
        <Media game={game} />
        <LiveNow sellers={live} links={links} />
        <Section id="features-title" title="The game">
          <ul className={styles.features}>
            {game.features.map((feature) => (
              <li key={feature} className="t-body-lg">
                {feature}
              </li>
            ))}
          </ul>
        </Section>
        <Section id="requirements-title" title="System requirements">
          <Requirements requirements={game.requirements} preLaunch={preLaunch} />
        </Section>
        <Section id="platforms-title" title="Platforms">
          <ul className={styles.platforms}>
            {game.platforms.map((platform) => (
              <li key={platform} className="t-body-lg">
                <span className={styles.mark} aria-hidden="true">
                  <PlatformMark platform={platform} />
                </span>
                {PLATFORM_NAME[platform]}
              </li>
            ))}
          </ul>
        </Section>
        <Section id="refund-title" title="Refunds">
          <p className="t-body-lg">{refundRule(terms)}</p>
        </Section>
        <Section id="studio-title" title="Studio">
          <p className="t-body-lg">{game.credit}</p>
        </Section>
      </div>
      {retired || bought ? null : (
        <GameBar heroId={HERO_ID}>
          <p>
            <Price price={price} size="t-mono-lg" />
          </p>
          {preLaunch ? (
            <ButtonLink variant="primary" href={`#${NOTIFY_FIELD_ID}`}>
              Notify me
            </ButtonLink>
          ) : null}
          {offer ? <BuyInBar slug={game.slug} offer={offer} links={links} /> : null}
        </GameBar>
      )}
    </article>
  );
}
