import type { ReactNode } from 'react';

import { DashboardChrome } from '../../chrome/dashboard-chrome';
import { ReaderTimeZone } from '../../chrome/reader-time-zone';
import { AccountBanners } from '../../dashboard-ui/account-news';
import { DashboardFrame } from '../../dashboard-ui/dashboard-frame';
import { KeepFresh } from '../../dashboard-ui/keep-fresh';
import { MilestoneNews } from '../../dashboard-ui/milestones';
import { ControlsButton } from '../../dashboard-ui/shortcuts';
import { LiveNow, StreamerSafeToggle } from '../../dashboard-ui/streamer-safe';
import { dashboardFrame } from '../../lib/dashboard-viewer';

/**
 * The creator dashboard's layout (design 5.2, 7.3, 8.1): the sections, in the top bar whether we
 * see them live and the streamer-safe toggle, under it what we have to tell them, and over the page
 * the card of what they have just reached. It sends nobody away: each page asks for its creator
 * itself, because Next.js does not run a layout again on every visit to a page inside it.
 */
export default async function DashboardLayout({ children }: { children: ReactNode }) {
  const { signedIn, settings, live, links, news, milestone } = await dashboardFrame();
  return (
    <DashboardFrame settings={settings} live={live} links={links}>
      <DashboardChrome
        live={<LiveNow />}
        news={<AccountBanners news={news} />}
        actions={
          <>
            <ControlsButton />
            <StreamerSafeToggle />
          </>
        }
      >
        {children}
      </DashboardChrome>
      {signedIn ? (
        <>
          <ReaderTimeZone />
          <KeepFresh />
          <MilestoneNews news={milestone} />
        </>
      ) : null}
    </DashboardFrame>
  );
}
