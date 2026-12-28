import { MAX_ACTIVE_DEVICES } from '@sp/config';
import { isGone, type LibraryBuild, type LibraryGame, type RefundStanding } from '@sp/db';
import { gamePath } from '@sp/domain';
import { formatDate, type DateContext } from '@sp/ui/format';

import { assetUrl } from '../lib/assets';
import { devicesPath } from '../lib/library-paths';
import { canAskFor, refundLine } from '../lib/refunds';
import { Picture } from '../storefront/picture';
import { ActivationSteps } from './activation-steps';
import { Download } from './download';
import styles from './library.module.css';
import { Refund } from './refund';

/** How they have the game, and since when or for how long. */
function howTheyHaveIt(
  { kind, order, playtestEndsAt }: LibraryGame,
  dates: DateContext,
): string | null {
  switch (kind) {
    case 'purchase':
      return order && `Bought on ${formatDate(order.paidAt, dates)}`;
    case 'creator':
      return 'Your free creator copy';
    case 'playtest':
      return `Your playtest copy${playtestEndsAt ? `, until ${formatDate(playtestEndsAt, dates)}` : ''}`;
    case 'review':
      return 'Your review copy';
  }
}

/** The channels, the game's own first, and what stands over the builds of the others. */
const CHANNELS = {
  stable: null,
  playtest: { name: 'Playtest build', note: null },
  early: { name: 'Early build', note: 'It can crash or lose a saved game.' },
} as const satisfies Record<LibraryBuild['channel'], { name: string; note: string | null } | null>;

/** The builds of one channel, which the button and its system are for. */
function Builds({
  game,
  channel,
  system,
  primary,
}: {
  game: LibraryGame;
  channel: LibraryBuild['channel'];
  system: LibraryBuild['platform'];
  primary: boolean;
}) {
  const [build, ...others] = game.builds.filter((one) => one.channel === channel);
  if (!build) return null;
  const download = (
    <Download
      licence={build.licenceId}
      builds={[build, ...others]}
      first={system}
      endsWithdrawal={channel === 'stable' && game.endsWithdrawal}
      primary={primary}
    />
  );
  const of = CHANNELS[channel];
  if (!of) return download;
  return (
    <div className={styles.extra}>
      <h3 className="t-label">{of.name}</h3>
      {of.note ? <p className={`t-body-sm ${styles.quiet}`}>{of.note}</p> : null}
      {download}
    </div>
  );
}

const on = ({ endedAt }: LibraryGame, dates: DateContext) =>
  endedAt ? ` on ${formatDate(endedAt, dates)}` : '';

/** What stands in the place of the download of a game that is on hold, or was taken away. */
function Without({ game, dates }: { game: LibraryGame; dates: DateContext }) {
  switch (game.state) {
    case 'on_hold':
      return (
        <p className="t-body">
          On hold, because the payment is disputed with your bank. Until the bank decides, you can’t
          download it or add a device.
        </p>
      );
    case 'paused':
      return (
        <p className="t-body">
          We’ve paused this copy, so you can’t download it or add a device. Our email about it says
          why. If we got it wrong, reply to it and a person looks at it.
        </p>
      );
    case 'dispute_lost':
      return (
        <p className="t-body">
          Your bank gave you the money back{on(game, dates)}, so this copy has ended.
        </p>
      );
    case 'ended':
      return (
        <p className="t-body">This copy ended{on(game, dates)}. Our email about it says why.</p>
      );
    default:
      return null;
  }
}

/** The refund of what they paid for: whether there can be one, or that there was. */
function RefundOf({
  game,
  standing,
  dates,
}: {
  game: LibraryGame;
  standing: RefundStanding | null;
  dates: DateContext;
}) {
  const refunded = game.state === 'refunded';
  if (!game.order || !(refunded || standing)) return null;
  // One and the same before and after, so whoever was in its dialog stays there.
  return (
    <Refund
      key={game.order.id}
      order={game.order.id}
      game={game.title}
      line={standing ? refundLine(standing, dates) : `Refunded${on(game, dates)}`}
      canAsk={standing !== null && canAskFor(standing)}
    />
  );
}

/**
 * A game in the library (design 7.2 Library item): its download for each system, the devices it is
 * on, and how to start playing. What is on hold or gone says so in the place of the download.
 */
export function LibraryItem({
  game,
  refund,
  system,
  dates,
}: {
  game: LibraryGame;
  /** How a refund of it stands; null when there is nothing to ask for. */
  refund: RefundStanding | null;
  /** The system this browser runs on. */
  system: LibraryBuild['platform'];
  dates: DateContext;
}) {
  const { slug, title, capsule, state } = game;
  const titleId = `game-${slug}`;
  const channels = (Object.keys(CHANNELS) as LibraryBuild['channel'][]).filter((channel) =>
    game.builds.some((build) => build.channel === channel),
  );
  return (
    <li className={styles.item} data-library-item={slug} data-state={state} data-game={slug}>
      <div className={styles.thumb} aria-hidden="true">
        {capsule && assetUrl(capsule.file) ? (
          // The name is beside it, so the picture is decoration here (design 11).
          <Picture
            picture={{ ...capsule, alt: '' }}
            width={1200}
            height={1600}
            sizes="(min-width: 768px) 160px, 72px"
            className={styles.thumbArt}
          />
        ) : null}
      </div>
      <section className={styles.about} aria-labelledby={titleId}>
        <div className={styles.name}>
          <h2 id={titleId} className="t-h3">
            <a href={gamePath(slug)} className="sp-tap">
              {title}
            </a>
          </h2>
          <p className={`t-body-sm ${styles.quiet}`}>{howTheyHaveIt(game, dates)}</p>
        </div>
        <Without game={game} dates={dates} />
        {state === 'ready' ? (
          <>
            {channels.length === 0 ? (
              <p className="t-body">
                There’s nothing to download yet. It shows up here as soon as there is.
              </p>
            ) : null}
            {channels.map((channel, at) => (
              <Builds key={channel} {...{ game, channel, system }} primary={at === 0} />
            ))}
            <details className={styles.howTo}>
              <summary className="t-body">How to start playing</summary>
              <ActivationSteps />
            </details>
          </>
        ) : null}
        {isGone(game) ? null : (
          <p className="t-body">
            <a href={devicesPath(slug)} className="sp-tap">
              Devices: {game.placesTaken} of {MAX_ACTIVE_DEVICES}
            </a>
          </p>
        )}
        <RefundOf game={game} standing={refund} dates={dates} />
      </section>
    </li>
  );
}
