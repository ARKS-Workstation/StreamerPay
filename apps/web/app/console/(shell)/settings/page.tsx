import { termSettings, TERMS_VERSION, type TermSetting } from '@sp/config';
import { formatMoney } from '@sp/ui/format';
import type { Metadata } from 'next';

import styles from '../../../../console-ui/console.module.css';
import { SettingsTable } from '../../../../console-ui/settings-table';
import { requireConsoleViewer } from '../../../../lib/console-viewer';

export const metadata: Metadata = { title: 'Settings · Console · StreamerPay' };

function written(row: TermSetting): string {
  const v = row.value;
  const value =
    typeof v === 'string'
      ? v
      : row.kind === 'cents'
        ? formatMoney(BigInt(v))
        : row.kind === 'bps'
          ? `${v / 100}%`
          : row.kind === 'count'
            ? `${v} ${row.unit ?? ''}`.trim()
            : `${v} ${row.kind}`;
  return row.placeholder ? `${value} (placeholder)` : value;
}

/**
 * The agreed terms of plan section 2, read-only (plan 14.2): each value as the code runs it,
 * with its config key. They change only through a reviewed code change.
 */
export default async function SettingsPage() {
  await requireConsoleViewer();
  return (
    <div className={styles.page}>
      <h1 className="t-h2">Settings</h1>
      <p className={`t-body ${styles.muted}`}>
        The agreed terms as the code runs them (version{' '}
        <code className="t-mono-sm">{TERMS_VERSION}</code>
        ). They change only through a reviewed code change, never here. Orders keep the terms in
        force when they were placed.
      </p>
      <SettingsTable
        rows={termSettings().map((row) => ({
          key: row.key,
          id: row.id,
          term: row.term,
          value: written(row),
          source: row.source,
        }))}
      />
    </div>
  );
}
