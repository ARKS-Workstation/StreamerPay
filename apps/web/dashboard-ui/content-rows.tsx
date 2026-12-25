import type { LinkHealth } from '@sp/domain';
import { ChannelMark, CopyButton, Icon, StatusChip, type StatusTone } from '@sp/ui/components';
import { formatDate, type DateContext } from '@sp/ui/format';
import {
  CircleCheck,
  Info,
  MonitorPlay,
  Radio,
  RefreshCw,
  TriangleAlert,
  type LucideIcon,
} from 'lucide-react';

import type { ContentRow } from '../lib/content';
import { Picture } from '../storefront/picture';
import styles from './content.module.css';
import { RecapFigures } from './recap-card';
import { StillPicture } from './still-picture';

/** What we know of a link (design 7.2). */
const HEALTH: Record<LinkHealth, { tone: StatusTone; label: string; icon: LucideIcon }> = {
  working: { tone: 'success', label: 'Working', icon: CircleCheck },
  missing: { tone: 'warning', label: 'Missing', icon: TriangleAlert },
  checking: { tone: 'info', label: 'Checking', icon: RefreshCw },
  code_only: { tone: 'neutral', label: 'Code only', icon: Info },
};

const PLATFORM = {
  twitch: { icon: Radio, noun: 'stream' },
  youtube: { icon: MonitorPlay, noun: 'video' },
} as const;

/** What to do about it, where there is something to do. */
function hint({ platform, link }: ContentRow): string | null {
  if (link === 'code_only') return 'Links in Shorts can’t be opened. Say your code or show it.';
  if (link !== 'missing') return null;
  return platform === 'youtube'
    ? 'Paste your link at the top of its description. We’ll re-check automatically.'
    : 'Nobody has come through your link yet. Paste it in your chat and your About section.';
}

/** Its picture, with what it is behind it until that is there, or when there is none. */
function Still({ row: { platform, picture, art } }: { row: ContentRow }) {
  return (
    <span className={styles.still} aria-hidden="true">
      <Icon icon={PLATFORM[platform].icon} size={20} />
      {picture ? <StillPicture src={picture} /> : null}
      {art ? <Picture picture={{ ...art, alt: '' }} width={616} height={353} sizes="96px" /> : null}
    </span>
  );
}

function Row({ row, dates, id }: { row: ContentRow; dates: DateContext; id: string }) {
  const { platform, title, game, at, live, link, sales, url, copy } = row;
  const { noun } = PLATFORM[platform];
  const name = <bdi id={id}>{title ?? `Untitled ${noun}`}</bdi>;
  const { tone, label, icon } = HEALTH[link];
  const advice = hint(row);
  return (
    <li className={`${styles.row} sp-lift`} data-content={row.id} data-link={link}>
      <Still row={row} />
      <div className={styles.text}>
        <p className={`t-body ${styles.title}`}>
          {url ? (
            <a href={url} className={styles.open}>
              {name}
            </a>
          ) : (
            name
          )}
        </p>
        <p className={`t-body-sm ${styles.facts}`}>
          <ChannelMark platform={platform} />
          {game ? <span>{game}</span> : null}
          {live ? (
            <span className={styles.live}>Live now</span>
          ) : at ? (
            <time dateTime={at.toISOString()}>{formatDate(at, dates)}</time>
          ) : null}
          {sales === null ? null : (
            <span className={sales > 0 ? styles.sold : ''} data-sales={sales}>
              {sales === 0 ? 'No sales yet' : `${sales} ${sales === 1 ? 'sale' : 'sales'}`}
            </span>
          )}
        </p>
        {row.recap ? <RecapFigures recap={row.recap} small /> : null}
        {advice ? <p className={`t-body-sm ${styles.advice}`}>{advice}</p> : null}
      </div>
      <div className={styles.link}>
        <span>
          <span className="sp-visually-hidden">Link: </span>
          <StatusChip tone={tone} label={label} icon={icon} />
        </span>
        {copy ? (
          <span>
            <CopyButton value={copy.value} describedBy={id}>
              {copy.what === 'code' ? 'Copy your code' : `Copy link for this ${noun}`}
            </CopyButton>
          </span>
        ) : null}
      </div>
    </li>
  );
}

/**
 * The creator's streams and videos with one of our games (plan 9.4, design 7.2 Content row): what
 * it was and when, how many sales came from it, whether its link works, and the link that says which
 * one it was opened from.
 */
export function ContentRows({
  rows,
  dates,
  label,
}: {
  rows: readonly ContentRow[];
  /** How the reader reads dates. */
  dates: DateContext;
  /** What the list is called, for screen readers. */
  label: string;
}) {
  return (
    <ul className={styles.rows} aria-label={label}>
      {rows.map((row) => {
        const key = `${row.platform}-${row.id}`;
        return <Row key={key} id={key} row={row} dates={dates} />;
      })}
    </ul>
  );
}
