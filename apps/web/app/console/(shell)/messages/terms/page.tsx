import type { Metadata } from 'next';
import Link from 'next/link';

import { ruleChoices } from '../../../../../chrome/terms-copy';
import styles from '../../../../../console-ui/console.module.css';
import { TermsView } from '../../../../../console-ui/terms-view';
import { requireConsoleViewer } from '../../../../../lib/console-viewer';
import { webSql } from '../../../../../lib/db';
import { consoleMoment } from '../../../../../lib/leads';
import { readerDateContext } from '../../../../../lib/reader';
import { TERMS_WORDS_MAX, termsNews } from '../../../../../lib/terms-notice';

export const metadata: Metadata = { title: 'New Creator Terms · Console · StreamerPay' };

/**
 * New Creator Terms (Creator Terms 29.2 to 29.9; in Messages, plan 14.2): a founder announces the
 * version that is on the site, and every creator who agreed to an earlier one hears about it once.
 */
export default async function TermsPage() {
  await requireConsoleViewer();
  const now = new Date();
  const [{ stand, announcements }, dates] = await Promise.all([
    termsNews(webSql(), now),
    readerDateContext(),
  ]);
  return (
    <div className={styles.page}>
      <p className="t-body-sm">
        <Link href="/console/messages" className="sp-tap">
          Messages
        </Link>{' '}
        / New Creator Terms
      </p>
      <TermsView
        stand={stand}
        rules={stand.state === 'ready' ? ruleChoices(stand.startsOn, now) : []}
        max={TERMS_WORDS_MAX}
        announced={announcements}
        when={consoleMoment(dates)}
      />
    </div>
  );
}
