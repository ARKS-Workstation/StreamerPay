import { terms } from '@sp/config';
import {
  isPreLaunch,
  type CreatorPage as Creator,
  type CreatorPageStream,
  type CreatorPageVideo,
  type StoreGame,
} from '@sp/db';
import type { StoreLinks } from '@sp/domain';
import { formatShare } from '@sp/emails';
import { Avatar, Icon, LiveIndicator } from '@sp/ui/components';
import type { DateContext } from '@sp/ui/format';
import { ArrowUpRight, Check } from 'lucide-react';
import type { ReactNode } from 'react';

import chrome from '../chrome/chrome.module.css';
import { CODE_BANNER_ID } from '../lib/creator-code';
import type { CodeOnPage } from '../lib/creator-page';
import { CodeButton } from './creator-code';
import styles from './creator-page.module.css';
import { GameCard } from './game-card';
import { LivePlayer } from './live-player';
import { invitedPitch } from './pitch';
import { storePrice } from './price';
import storefront from './storefront.module.css';
import { VideoCard } from './video-card';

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
 * there, as large as the offer (plan 9.9, Creator Terms 19.6). The streamer whose page it is reads
 * what it does for their viewers, since they cannot use it (6.2).
 */
function CodeBanner({
  creator: { handle, name },
  code: { code, applied, other, own },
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
  if (own) {
    title = (
      <>
        Your code <Code>{code}</Code>
      </>
    );
    offer = (
      <>
        Your viewers get {off} off {each}. You can’t use your own code
        {other === null ? (
          '.'
        ) : (
          <>
            , and <Code>{other}</Code> still applies.
          </>
        )}
      </>
    );
  } else if (applied) {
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
      data-code-banner={own ? 'own' : applied ? 'applied' : other === null ? 'none' : 'other'}
    >
      <div className={styles.says}>
        <h2 id="code-title" className={`t-h3 ${styles.title}`}>
          {applied ? <Icon icon={Check} size={24} className={styles.check} /> : null}
          <span>{title}</span>
        </h2>
        <p className="t-body">{offer}</p>
        <p className="t-body" data-disclosure="">
          {own ? (
            'They read here that you earn a commission when they buy with it.'
          ) : (
            <>
              <Name>{name}</Name> earns a commission when you buy with code <Code>{code}</Code>.
            </>
          )}
        </p>
      </div>
      {applied || own ? null : (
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

/** What a live streamer's page plays, and where the player is. */
export interface LiveStream extends CreatorPageStream {
  player: string;
}

/** Their stream while they are live: what is on, and Twitch's player behind a press. */
function LiveNow({
  name,
  stream: { game, player },
  gameHref,
}: {
  name: string;
  stream: LiveStream;
  gameHref: (slug: string) => string;
}) {
  return (
    <section className={styles.live} aria-labelledby="live-title">
      <div className={styles.now}>
        <p>
          <LiveIndicator />
        </p>
        <h2 id="live-title" className="t-h2">
          <Name>{name}</Name> is live
        </h2>
        <p className="t-body">
          {game ? (
            <>
              Playing <a href={gameHref(game.slug)}>{game.title}</a> on Twitch.
            </>
          ) : (
            'Streaming on Twitch.'
          )}
        </p>
        <p className="t-body-sm">
          The player is Twitch’s. It loads when you press “Play stream”, and can set its own
          cookies.
        </p>
      </div>
      <LivePlayer src={player} title={`${name} on Twitch`} />
    </section>
  );
}

/**
 * The way in for another streamer, by the invite of the one whose page this is (plan 9.9, 12.7),
 * and right with it that they earn from it (Creator Terms 36.32).
 */
function InviteFooter({
  creator: { name, code },
  links,
}: {
  creator: Pick<Creator, 'name' | 'code'>;
  links: StoreLinks;
}) {
  return (
    <section className={styles.invite} aria-labelledby="invite-title" data-invite="">
      <h2 id="invite-title" className="t-h4">
        Do you stream too?
      </h2>
      <p className="t-body">
        {invitedPitch()}{' '}
        <a href={links.invite(code)}>
          Join via <Name>{name}</Name>
        </a>
      </p>
      <p className="t-body">
        <Name>{name}</Name> earns a referral share, paid by us.
      </p>
    </section>
  );
}

/**
 * The body of a streamer's own page (plan 9.9, T41, design 7.3), in the site's own dress: their
 * picture, name and channel, what their code does, their stream while they are live, the games,
 * each through their link, so an address copied from here is still theirs, their latest videos,
 * and once it is unlocked their invite to other streamers.
 */
export function CreatorPage({
  creator,
  games,
  code,
  tag,
  links,
  stream,
  videos,
  dates,
}: {
  creator: Creator;
  games: readonly StoreGame[];
  code: CodeOnPage;
  /** The tag of the link that led here, which the games' links carry on. */
  tag: string | null;
  links: StoreLinks;
  /** Null while they are not live on Twitch. */
  stream: LiveStream | null;
  videos: readonly CreatorPageVideo[];
  /** How the reader reads dates. */
  dates: DateContext;
}) {
  const { handle, name, channels, avatarUrl } = creator;
  const gameHref = (slug: string) => links.game(slug, { code: code.code, tag });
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
      {stream ? <LiveNow name={name} stream={stream} gameHref={gameHref} /> : null}
      <section aria-labelledby="games-title">
        <h2 id="games-title" className="sp-visually-hidden">
          Games
        </h2>
        <ul className={storefront.games}>
          {games.map((game) => (
            <li key={game.slug}>
              <GameCard
                slug={game.slug}
                href={gameHref(game.slug)}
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
      {videos.length > 0 ? (
        <section className={styles.videos} aria-labelledby="videos-title">
          <h2 id="videos-title" className="t-h2">
            Latest videos
          </h2>
          <ul className={`${storefront.games} ${styles.videoCards}`}>
            {videos.map((video) => (
              <li key={video.id}>
                <VideoCard
                  video={video}
                  picture={links.creatorVideoPicture(handle, video.id)}
                  dates={dates}
                />
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {creator.invites ? <InviteFooter creator={creator} links={links} /> : null}
    </div>
  );
}
