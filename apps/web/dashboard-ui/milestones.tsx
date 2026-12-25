'use client';

import type { MilestoneName } from '@sp/db';
import { MilestoneCard, Money, UnlockTile } from '@sp/ui/components';
import {
  BadgeCheck,
  Banknote,
  CircleCheck,
  Coins,
  Link as LinkIcon,
  LockOpen,
  Ticket,
  UserPlus,
  type LucideIcon,
} from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useState, useSyncExternalStore } from 'react';

import type { MilestonesShownBody } from '../lib/milestones';
import dashboard from './dashboard.module.css';
import styles from './milestones.module.css';
import { UNLOCKS_ID } from './places';

const ICONS: Readonly<Record<MilestoneName, LucideIcon>> = {
  code: Ticket,
  link_live: LinkIcon,
  invites: UserPlus,
  first_sale: Coins,
  first_sale_cleared: CircleCheck,
  first_payout: Banknote,
  proven_seller: BadgeCheck,
};

/** A milestone in the Unlocks list. */
export interface UnlockRow {
  name: MilestoneName;
  title: string;
  day: string;
}

/** The Unlocks list on Home (design 7.2): every milestone with its date, the latest first. */
export function Unlocks({ rows }: { rows: readonly UnlockRow[] }) {
  if (rows.length === 0) return null;
  return (
    <section id={UNLOCKS_ID} className={dashboard.section} aria-labelledby="unlocks-title">
      <h2 id="unlocks-title" className="t-h4">
        Unlocks
      </h2>
      <ul className={styles.list}>
        {rows.map(({ name, title, day }) => (
          <li key={name} data-unlock={name}>
            <UnlockTile icon={ICONS[name]} size="sm" />
            <span className="t-body">{title}</span>
            <span className={`t-body-sm ${dashboard.quiet}`} data-when="">
              {day}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The card for what they have reached and not seen yet: one milestone, or several at once. */
export interface MilestoneCardView {
  names: MilestoneName[];
  title: string;
  /** The line under the title; after the amount, if there is one. */
  line: string;
  /** What it came to; null cents while streamer-safe mode is on. */
  money: { cents: bigint | null } | null;
  action: { href: string; label: string } | null;
}

/** Tells the server that the card was on the screen, once it is. */
function CardShown({ names }: MilestonesShownBody) {
  useEffect(() => {
    const tell = () => {
      if (document.visibilityState !== 'visible') return;
      document.removeEventListener('visibilitychange', tell);
      // One that does not get through is shown once more on another day, and nothing else.
      void fetch('/dashboard/milestones/shown', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ names } satisfies MilestonesShownBody),
        keepalive: true,
      }).catch(() => undefined);
    };
    document.addEventListener('visibilitychange', tell);
    tell();
    return () => document.removeEventListener('visibilitychange', tell);
  }, [names]);
  return null;
}

const nothing = () => () => undefined;

/**
 * Shows the card of a new milestone at the top right of whatever dashboard page they are on, one in
 * a page view (design 6.2, 7.2). It comes with the page, or while they watch it: the dashboard asks
 * for itself again every minute. The next one waits for the next page.
 */
export function MilestoneNews({ news }: { news: MilestoneCardView | null }) {
  const path = usePathname();
  // Before this runs in the browser nothing could play or close it.
  const running = useSyncExternalStore(
    nothing,
    () => true,
    () => false,
  );
  const [card, setCard] = useState<{ view: MilestoneCardView; path: string } | null>(null);
  const [open, setOpen] = useState(false);
  const [seen, setSeen] = useState<readonly MilestoneName[]>([]);
  if (
    running &&
    news &&
    !open &&
    card?.path !== path &&
    news.names.some((name) => !seen.includes(name))
  ) {
    setCard({ view: news, path });
    setSeen([...seen, ...news.names]);
    setOpen(true);
  }
  const view = open ? card?.view : undefined;
  return (
    <div role="status" className={styles.news}>
      {view ? (
        <MilestoneCard
          key={view.names.join(' ')}
          icon={view.names.length > 1 ? LockOpen : ICONS[view.names[0] ?? 'code']}
          title={view.title}
          onClose={() => setOpen(false)}
          action={
            view.action ? (
              <Link href={view.action.href} className="sp-tap" onClick={() => setOpen(false)}>
                {view.action.label}
              </Link>
            ) : null
          }
        >
          {view.money ? (
            <>
              <Money cents={view.money.cents} />{' '}
            </>
          ) : null}
          {view.line}
          <CardShown names={view.names} />
        </MilestoneCard>
      ) : null}
    </div>
  );
}
