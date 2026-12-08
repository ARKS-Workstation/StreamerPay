import type { StatusBanner as StoredBanner, SwitchReader } from '@sp/db';
import { Banner } from '@sp/ui/components';

import { webSwitches } from '../lib/db';
import { webLogger } from '../lib/log';

/** The link's words: the banner stores one sentence and, optionally, where to read more. */
export const BANNER_LINK_LABEL = 'Details';

/** The banner to show, or null; a switch table that cannot answer shows none (plan 3.8). */
export async function readStatusBanner(
  switches: SwitchReader = webSwitches(),
): Promise<StoredBanner | null> {
  try {
    return await switches.statusBanner();
  } catch (error) {
    webLogger().error({ err: error }, 'status banner unreadable');
    return null;
  }
}

/**
 * The site's status banner (plan 3.8, design 7.2 Banner): full width under the header in every
 * layout, set by a founder through the audited console switch, and shown within 10 seconds of a
 * change (the switch cache). A danger banner cannot be dismissed.
 */
export async function StatusBanner() {
  const banner = await readStatusBanner();
  if (!banner) return null;
  return (
    <div data-status-banner="">
      <Banner
        level={banner.level}
        message={banner.message}
        {...(banner.link ? { link: { href: banner.link, label: BANNER_LINK_LABEL } } : {})}
      />
    </div>
  );
}
