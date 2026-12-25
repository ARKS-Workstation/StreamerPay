import type { Metadata } from 'next';
import Link from 'next/link';

import styles from '../../../../../../console-ui/console.module.css';
import { PolicyView } from '../../../../../../console-ui/news-view';
import { policyNews } from '../../../../../../lib/account-news';
import { requireConsoleViewer } from '../../../../../../lib/console-viewer';
import { webSql } from '../../../../../../lib/db';
import { consoleMoment } from '../../../../../../lib/leads';
import { readerDateContext } from '../../../../../../lib/reader';
import { TERMS_WORDS_MAX } from '../../../../../../lib/terms-notice';

export const metadata: Metadata = { title: 'New Privacy Policy · Console · StreamerPay' };

/**
 * A new version of the Privacy Policy (25.2; in Messages, plan 14.2): a founder announces the one that
 * is on the site, and everybody with an account hears about it, or writes down that it is a small fix.
 */
export default async function PrivacyNewsPage() {
  await requireConsoleViewer();
  const [{ stand, news }, dates] = await Promise.all([
    policyNews(webSql(), new Date()),
    readerDateContext(),
  ]);
  return (
    <div className={styles.page}>
      <p className="t-body-sm">
        <Link href="/console/messages" className="sp-tap">
          Messages
        </Link>{' '}
        / New Privacy Policy
      </p>
      <PolicyView stand={stand} max={TERMS_WORDS_MAX} news={news} when={consoleMoment(dates)} />
    </div>
  );
}
