'use client';

import { NEW_ADDRESS_PATH, NOTICES_PATH } from '@sp/domain/links';
import { Banner, useStreamerSafe, type BannerLevel } from '@sp/ui/components';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect } from 'react';

import type { NoticesSeenBody } from '../lib/notices';

/** What we have to tell a creator on whatever page of the dashboard they open. */
export interface AccountNews {
  /** Notices about our terms or their account that they have not read. */
  unread: {
    /** The newest one's ID. */
    newest: string;
    /** We have noted already that their dashboard showed it. */
    shown: boolean;
    count: number;
    level: BannerLevel;
    /** The newest one's title; null while streamer-safe mode is on. */
    title: string | null;
  } | null;
  /** Why our emails to them are stopped, when another address would help. */
  stopped: 'bounce' | 'complaint' | null;
}

/**
 * Tells the server that the notices are on the screen, once they are: a period that one of them
 * begins can begin with that (Creator Terms 34.8).
 */
export function NoticesSeen({ newest, read }: NoticesSeenBody) {
  const { refresh } = useRouter();
  useEffect(() => {
    const body: NoticesSeenBody = { newest, read };
    const tell = async () => {
      if (document.visibilityState !== 'visible') return;
      document.removeEventListener('visibilitychange', onChange);
      const response = await fetch(`${NOTICES_PATH}/seen`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        keepalive: true,
      }).catch(() => null);
      // The banner goes with it. One that did not get through is told again on the next page.
      if (response?.ok && read) refresh();
    };
    const onChange = () => void tell();
    document.addEventListener('visibilitychange', onChange);
    onChange();
    return () => document.removeEventListener('visibilitychange', onChange);
  }, [newest, read, refresh]);
  return null;
}

const STOPPED: Record<NonNullable<AccountNews['stopped']>, string> = {
  bounce: 'Our emails to you bounced, so we’ve stopped them.',
  complaint: 'An email from us was marked as spam, so we’ve stopped them all.',
};

/**
 * Under the top bar of every dashboard page: notices they have not read, and that our emails do not
 * reach them (Creator Terms 26.6, 34.6). A notice's banner stays until they have read it. While
 * streamer-safe mode is on, it says only that there is one.
 */
export function AccountBanners({ news: { unread, stopped } }: { news: AccountNews }) {
  const safe = useStreamerSafe();
  const path = usePathname();
  const title = unread && !safe.on ? unread.title : null;
  return (
    <>
      {unread && path !== NOTICES_PATH ? (
        <>
          <Banner
            level={title === null ? 'info' : unread.level}
            message={
              unread.count > 1
                ? `You have ${unread.count} new notices from us.`
                : title === null
                  ? 'You have a new notice from us.'
                  : `${title}.`
            }
            link={{ href: NOTICES_PATH, label: 'Read more' }}
            dismissible={false}
          />
          {unread.shown ? null : <NoticesSeen newest={unread.newest} read={false} />}
        </>
      ) : null}
      {stopped && path !== NEW_ADDRESS_PATH ? (
        <Banner
          level="warning"
          message={STOPPED[stopped]}
          link={{ href: NEW_ADDRESS_PATH, label: 'Give us another address' }}
        />
      ) : null}
    </>
  );
}
