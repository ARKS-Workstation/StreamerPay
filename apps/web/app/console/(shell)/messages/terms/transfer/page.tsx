import { accountNews, listStoreGames } from '@sp/db';
import type { Metadata } from 'next';
import Link from 'next/link';

import styles from '../../../../../../console-ui/console.module.css';
import { TransferView } from '../../../../../../console-ui/news-view';
import { requireConsoleViewer } from '../../../../../../lib/console-viewer';
import { webSql } from '../../../../../../lib/db';
import { consoleMoment } from '../../../../../../lib/leads';
import { readerDateContext } from '../../../../../../lib/reader';
import { TERMS_WORDS_MAX } from '../../../../../../lib/terms-notice';

export const metadata: Metadata = {
  title: 'A game moves to another company · Console · StreamerPay',
};

/** That a game moves to another company (Buyer Terms 24.4): a founder tells everybody who has it. */
export default async function TransferPage() {
  await requireConsoleViewer();
  const sql = webSql();
  const [games, news, dates] = await Promise.all([
    listStoreGames(sql),
    accountNews(sql, 'transfer'),
    readerDateContext(),
  ]);
  return (
    <div className={styles.page}>
      <p className="t-body-sm">
        <Link href="/console/messages" className="sp-tap">
          Messages
        </Link>{' '}
        / A game moves
      </p>
      <TransferView
        games={games.map(({ slug, title }) => ({ slug, title }))}
        max={TERMS_WORDS_MAX}
        news={news}
        when={consoleMoment(dates)}
      />
    </div>
  );
}
