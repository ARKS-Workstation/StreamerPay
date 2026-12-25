import { listAuditRecords } from '@sp/db';
import { Button, TextField } from '@sp/ui/components';
import type { Metadata } from 'next';

import { AuditView } from '../../../../console-ui/audit-view';
import styles from '../../../../console-ui/console.module.css';
import { requireConsoleViewer } from '../../../../lib/console-viewer';
import { webSql } from '../../../../lib/db';
import { readerDateContext } from '../../../../lib/reader';

export const metadata: Metadata = { title: 'Audit log · Console · StreamerPay' };

const PAGE = 50;

/**
 * The audit log (plan 3.8, 14.2): every console action with its actor, the values before and
 * after, and the reason; newest first, 50 at a time, searchable by action, entity or reason, and by
 * the ID of whatever a row names.
 */
export default async function AuditLogPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requireConsoleViewer();
  const query = await searchParams;
  const q = typeof query.q === 'string' ? query.q : '';
  const before = typeof query.before === 'string' ? query.before : undefined;
  const [records, dates] = await Promise.all([
    listAuditRecords(webSql(), { search: q, limit: PAGE, ...(before ? { before } : {}) }),
    readerDateContext(),
  ]);
  const when = new Intl.DateTimeFormat(dates.locale, {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: dates.timeZone,
  });
  const last = records.at(-1);
  const older =
    records.length === PAGE && last
      ? `/console/audit-log?${new URLSearchParams({ ...(q ? { q } : {}), before: last.id }).toString()}`
      : null;
  return (
    <div className={styles.page}>
      <h1 className="t-h2">Audit log</h1>
      <form className={styles.searchForm} action="/console/audit-log" method="get" role="search">
        <TextField
          label="Search"
          name="q"
          defaultValue={q}
          placeholder="An action, entity or reason"
          shortcut="/"
        />
        <Button type="submit" variant="secondary" size="sm">
          Search
        </Button>
      </form>
      <AuditView
        rows={records.map((r) => ({
          id: r.id,
          when: when.format(r.at),
          who: r.actorEmail ?? r.actor.replace(/^(system|founder):/, '$1 '),
          action: r.action,
          entity: r.entity,
          reason: r.reason ?? '',
          before: r.before,
          after: r.after,
        }))}
      />
      <nav className={styles.pager} aria-label="Pages">
        {before ? (
          <a
            href={
              q
                ? `/console/audit-log?${new URLSearchParams({ q }).toString()}`
                : '/console/audit-log'
            }
            className="sp-tap"
          >
            Newest
          </a>
        ) : null}
        {older ? (
          <a href={older} className="sp-tap">
            Older entries
          </a>
        ) : null}
      </nav>
    </div>
  );
}
