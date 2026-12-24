import { terms } from '@sp/config';
import { isPreLaunch, type CreatorPage as Creator, type StoreGame } from '@sp/db';
import type { StoreLinks } from '@sp/domain';
import { formatShare } from '@sp/emails';
import { Avatar, Icon } from '@sp/ui/components';
import { ArrowUpRight, Check } from 'lucide-react';
import type { ReactNode } from 'react';

import chrome from '../chrome/chrome.module.css';
import { CODE_BANNER_ID } from '../lib/creator-code';
import type { CodeOnPage } from '../lib/creator-page';
import { CodeButton } from './creator-code';
import styles from './creator-page.module.css';
import { GameCard } from './game-card';
import { storePrice } from './price';
import storefront from './storefront.module.css';

/** A creator code in a sentence: in the mono family, where `0` and `O` differ (design 4.1). */
const Code = ({ children }: { children: string }) => (
  <span className={styles.code}>{children}</span>
);

/** A streamer's name in a sentence, whichever way its own writing runs. */
const Name = ({ children }: { children: string }) => <bdi>{children}</bdi>;

/**
 * What the page says about codes (design 7.3, T11): theirs applies; or another streamer's came
 * first and stays until the buyer changes it by hand; or none does, which only a page opened
 * without its link can show. Whichever it is, the line that they earn a commission is right
 * there, as large as the offer (plan 9.9, Creator Terms 19.6).
 */
function CodeBanner({
  creator: { handle, name },
  code: { code, applied, other },
  toCome,
  tag,
  links,
}: {
  creator: Pick<Creator, 'handle' | 'name'>;
  code: CodeOnPage;
  /** Whether no game can be bought yet. */
  toCome: boolean;
  tag: string | null;
  links: StoreLinks;
}) {
  const off = formatShare(terms.code_discount_bps);
  const each = toCome ? 'each game once it’s out' : 'each game';
  let title: ReactNode;
  let offer: ReactNode;
  if (applied) {
    title = (
      <>
        Code <Code>{code}</Code> applied
      </>
    );
    offer = `You get ${off} off ${each}.`;
  } else if (other !== null) {
    title = (
      <>
        Your code is still <Code>{other}</Code>
      </>
    );
    offer = (
      <>
        This page has code <Code>{code}</Code>, which takes off the same {off}.
      </>
    );
  } else {
    title = (
      <>
        Code <Code>{code}</Code>
      </>
    );
    offer = `It takes ${off} off ${each}.`;
  }
  return (
    <section
      id={CODE_BANNER_ID}
      className={styles.banner}
      aria-labelledby="code-title"
      data-code-banner={applied ? 'applied' : other === null ? 'none' : 'other'}
    >
      <div className={styles.says}>
        <h2 id="code-title" className={`t-h3 ${styles.title}`}>
          {applied ? <Icon icon={Check} size={24} className={styles.check} /> : null}
          <span>{title}</span>
        </h2>
        <p className="t-body">{offer}</p>
        <p className="t-body" data-disclosure="">
          <Name>{name}</Name> earns a commission when you buy with code <Code>{code}</Code>.
        </p>
      </div>
      {applied ? null : (
        <CodeButton
          action={links.removeCode}
          returnTo={`${links.creator(handle, tag)}#${CODE_BANNER_ID}`}
          variant="secondary"
          size="md"
        >
          {other === null ? `Use code ${code}` : `Use ${code} instead`}
        </CodeButton>
      )}
    </section>
  );
}

/**
 * The body of a streamer's own page (plan 9.9, T41, design 7.3), in the site's own dress: their
 * picture, name and channel, what their code does, and the games, each through their link, so an
 * address copied from here is still theirs. The Twitch player (M1b.42) goes between the code and
 * the games.
 */
export function CreatorPage({
  creator,
  games,
  code,
  tag,
  links,
}: {
  creator: Creator;
  games: readonly StoreGame[];
  code: CodeOnPage;
  /** The tag of the link that led here, which the games' links carry on. */
  tag: string | null;
  links: StoreLinks;
}) {
  const { handle, name, channels, avatarUrl } = creator;
  const discount = code.applied || code.other !== null ? terms.code_discount_bps : null;
  return (
    <div className={`${chrome.container} ${styles.page}`}>
      <div className={styles.who}>
        <Avatar
          name={name}
          size={96}
          {...(avatarUrl ? { src: links.creatorAvatar(handle) } : {})}
        />
        <div className={styles.about}>
          <h1 className={`t-h1 ${styles.name}`}>
            <Name>{name}</Name>
          </h1>
          {channels.length > 0 ? (
            <ul className={styles.channels}>
              {channels.map(({ url, login }) => (
                <li key={url}>
                  <a href={url} className={`${login ? 't-mono' : 't-body'} ${styles.channel}`}>
                    {login ? `twitch.tv/${login}` : 'YouTube channel'}
                    <Icon icon={ArrowUpRight} size={16} />
                  </a>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      </div>
      <CodeBanner
        creator={creator}
        code={code}
        toCome={games.every(isPreLaunch)}
        tag={tag}
        links={links}
      />
      <section aria-labelledby="games-title">
        <h2 id="games-title" className="sp-visually-hidden">
          Games
        </h2>
        <ul className={storefront.games}>
          {games.map((game) => (
            <li key={game.slug}>
              <GameCard
                slug={game.slug}
                href={links.game(game.slug, { code: code.code, tag })}
                title={game.title}
                preLaunch={isPreLaunch(game)}
                price={storePrice(game.listPriceCents, discount)}
                platforms={game.platforms}
                capsule={game.capsule}
              />
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
