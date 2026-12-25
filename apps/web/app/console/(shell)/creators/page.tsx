import { CREATOR_STANDINGS, CREATOR_TIERS, creatorCounts, listCreators } from '@sp/db';
import type { Metadata } from 'next';
import Link from 'next/link';

import { STANDING, TIER_NAMES } from '../../../../chrome/creator-copy';
import styles from '../../../../console-ui/console.module.css';
import { CreatorFinder, CreatorList } from '../../../../console-ui/creators';
import own from '../../../../console-ui/creators.module.css';
import imports from '../../../../console-ui/lead-import.module.css';
import { requireConsoleViewer } from '../../../../lib/console-viewer';
import { creatorListRow } from '../../../../lib/creators';
import { webSql } from '../../../../lib/db';
import { oneParam } from '../../../../lib/join';
import { readerDateContext } from '../../../../lib/reader';

export const metadata: Metadata = { title: 'Creators · Console · StreamerPay' };

const PAGE = 50;

interface Choice {
  label: string;
  count: number;
  href: string;
  current: boolean;
}

function Filter({ label, choices }: { label: string; choices: readonly Choice[] }) {
  return (
    <ul className={imports.filters} aria-label={label}>
      {choices.map((choice) => (
        <li key={choice.label}>
          <Link
            className={`t-body-sm ${imports.filter}`}
            href={choice.href}
            aria-current={choice.current ? 'true' : undefined}
          >
            {choice.label}{' '}
            <span className="t-mono-sm" data-count="">
              {choice.count}
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}

/**
 * Creators (plan 14.2): everybody who signed up as a streamer, whoever joined last first, with a
 * search and filters by where the account stands and by tier. Each opens its own page. Closed
 * accounts are behind their own filter.
 */
export default async function CreatorsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requireConsoleViewer();
  const query = await searchParams;
  const standing = CREATOR_STANDINGS.find((one) => one === query.status) ?? null;
  const tier = CREATOR_TIERS.find((one) => one === query.tier) ?? null;
  const before = oneParam(query.before) ?? null;
  const sql = webSql();
  const [creators, counts, dates] = await Promise.all([
    // One more than a page, to know whether an older page has any.
    listCreators(sql, { standing, tier, before, limit: PAGE + 1 }),
    creatorCounts(sql),
    readerDateContext(),
  ]);
  const address = (chosen: Partial<Record<'standing' | 'tier' | 'before', string | null>>) => {
    const params = new URLSearchParams();
    if (chosen.standing) params.set('status', chosen.standing);
    if (chosen.tier) params.set('tier', chosen.tier);
    if (chosen.before) params.set('before', chosen.before);
    return `/console/creators${params.size > 0 ? `?${params.toString()}` : ''}`;
  };
  /** How many there are with this status and tier; every one that is not closed for no status. */
  const count = (at: typeof standing, of: typeof tier) =>
    counts
      .filter((one) => (at ? one.standing === at : one.standing !== 'closed'))
      .filter((one) => !of || one.tier === of)
      .reduce((sum, one) => sum + one.count, 0);
  const shown = creators.slice(0, PAGE);
  const last = creators.length > PAGE ? shown.at(-1) : undefined;

  return (
    <div className={styles.page}>
      <h1 className="t-h2">Creators</h1>
      <p className={`t-body ${styles.muted}`}>
        Everybody who signed up as a streamer. If somebody reports a creator’s page, take it down on{' '}
        <Link href="/console/creators/pages">Reported pages</Link>.
      </p>
      <CreatorFinder>
        <div className={own.group}>
          <Filter
            label="Status"
            choices={[
              {
                label: 'Not closed',
                count: count(null, tier),
                href: address({ tier }),
                current: standing === null,
              },
              ...CREATOR_STANDINGS.map((one) => ({
                label: STANDING[one].label,
                count: count(one, tier),
                href: address({ standing: one, tier }),
                current: standing === one,
              })),
            ]}
          />
          <Filter
            label="Tier"
            choices={[
              {
                label: 'Any tier',
                count: count(standing, null),
                href: address({ standing }),
                current: tier === null,
              },
              ...CREATOR_TIERS.map((one) => ({
                label: TIER_NAMES[one],
                count: count(standing, one),
                href: address({ standing, tier: one }),
                current: tier === one,
              })),
            ]}
          />
        </div>
        <CreatorList
          // Another page is another table: the keyboard starts at its top.
          key={address({ standing, tier, before })}
          rows={shown.map((creator) => creatorListRow(creator, dates))}
          filtered={standing !== null || tier !== null}
          older={before !== null}
        />
        {last ? (
          <Link className="t-body-sm sp-tap" href={address({ standing, tier, before: last.id })}>
            Who joined before these
          </Link>
        ) : null}
      </CreatorFinder>
    </div>
  );
}
