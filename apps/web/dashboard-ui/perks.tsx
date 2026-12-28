import { PROVEN_SELLER_MIN_CENTS } from '@sp/config';
import type { Perks as CreatorPerks } from '@sp/db';
import { formatMoney } from '@sp/ui/format';
import { Switch } from '@sp/ui/components';

import styles from './dashboard.module.css';
import { PERKS_ID } from './places';
import { SettingSwitch } from './setting-switch';

/** What has to happen first for "Live now" (plan 9.2, Creator Terms 5.4 and 5.5). */
const NEEDS_FULL_TIER =
  'Opens once your channel is at full tier: after we’ve seen a stream or video of yours with one of our games and your code or link.';

/**
 * The perks of a proven seller (plan 9.11, design 7.2): early builds, and their channel on a game's
 * page while they are live with it. Before that, the one line on how they open.
 */
export function Perks({
  perks: { proven, fullTier, earlyBuilds, liveNow },
}: {
  perks: CreatorPerks;
}) {
  return (
    <section
      className={styles.section}
      aria-labelledby={PERKS_ID}
      data-perks={proven ? 'open' : 'locked'}
    >
      <div className={styles.heading}>
        <h2 id={PERKS_ID} className="t-h4">
          Perks
        </h2>
        {proven ? null : (
          <p className={`t-body ${styles.quiet}`}>
            Early builds, and a place under “Live now” on our game pages. Unlocks once you’ve
            cleared {formatMoney(BigInt(PROVEN_SELLER_MIN_CENTS))} in commission from different
            buyers.
          </p>
        )}
      </div>
      {proven ? (
        <div className={styles.switches}>
          <SettingSwitch
            setting="earlyBuilds"
            on={earlyBuilds}
            label="Early builds"
            note="New versions of our games before everyone else, with your creator copy. They can crash or lose a saved game."
          />
          {fullTier ? (
            <SettingSwitch
              setting="liveNow"
              on={liveNow}
              label="Live now slot on game pages"
              note="While you’re live with one of our games, its page links to your channel. On YouTube, the game’s name has to be in your title. The link never applies your code."
            />
          ) : (
            <Switch
              label="Live now slot on game pages"
              checked={false}
              disabledReason={NEEDS_FULL_TIER}
            />
          )}
        </div>
      ) : null}
    </section>
  );
}
