import { creatorNotices } from '@sp/db';
import { ownLinks, paragraphsOf } from '@sp/emails';
import { formatDate } from '@sp/ui/format';

import pageStyles from '../../../dashboard-ui/dashboard.module.css';
import { NoticeList, type NoticeView } from '../../../dashboard-ui/notice-list';
import { dashboardCreator, hidePrivate } from '../../../lib/dashboard-viewer';
import { webSql } from '../../../lib/db';
import { webOurHosts } from '../../../lib/env';
import { privatePageMetadata } from '../../../lib/metadata';
import { readerDateContext } from '../../../lib/reader';

export const metadata = privatePageMetadata('Notices');

/** A paragraph cut where our own links are; anything else that looks like one stays text. */
function parts(text: string): NoticeView['paragraphs'][number] {
  const cut: NoticeView['paragraphs'][number] = [];
  let from = 0;
  for (const { at, href } of ownLinks(text, webOurHosts())) {
    cut.push(text.slice(from, at), { href });
    from = at + href.length;
  }
  return [...cut, text.slice(from)].filter((part) => part !== '');
}

/**
 * Dashboard Notices (Creator Terms 26.6, 34.6, 34.8): what we told this creator about our terms and
 * their account, word for word as we emailed it, and from when a time counts if that did not arrive.
 */
export default async function NoticesPage() {
  const creator = await dashboardCreator();
  const now = new Date();
  const [notices, hide, reader] = await Promise.all([
    creatorNotices(webSql(), creator.creatorId, now),
    hidePrivate(),
    readerDateContext(),
  ]);
  const views = notices.map((notice): NoticeView => ({
    id: notice.id,
    title: notice.subject,
    day: formatDate(notice.createdAt, reader),
    paragraphs: paragraphsOf(notice.body).map(parts),
    // They see it now, if they have not before.
    startsOn: notice.undelivered ? formatDate(notice.startedAt ?? now, reader) : null,
  }));
  return (
    <div className={pageStyles.page}>
      <div className={pageStyles.heading}>
        <h1 className="t-h2">Notices</h1>
        <p className={`t-body ${pageStyles.quiet}`}>
          What we told you about our terms and your account. We email you each of them too.
        </p>
      </div>
      <NoticeList notices={hide(views)} />
    </div>
  );
}
