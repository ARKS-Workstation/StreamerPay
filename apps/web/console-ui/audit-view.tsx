'use client';

import { DataTable, type Column } from '@sp/ui/components';
import { useState } from 'react';

import { auditDiff } from '../lib/audit-diff';
import styles from './console.module.css';

export interface AuditRow {
  id: string;
  when: string;
  who: string;
  action: string;
  entity: string;
  reason: string;
  before: unknown;
  after: unknown;
}

const COLUMNS: readonly Column<AuditRow>[] = [
  { key: 'when', header: 'When', when: true, render: (row) => row.when },
  { key: 'who', header: 'Who', render: (row) => row.who },
  {
    key: 'action',
    header: 'Action',
    render: (row) => <code className="t-mono-sm">{row.action}</code>,
  },
  {
    key: 'entity',
    header: 'Entity',
    render: (row) => <code className="t-mono-sm">{row.entity}</code>,
  },
  { key: 'reason', header: 'Reason', render: (row) => row.reason || '—' },
];

/** The values before and after, line by line: `−` removed, `+` added (design 7.2 Audit diff). */
export function AuditDiff({ before, after }: { before: unknown; after: unknown }) {
  const lines = auditDiff(before, after);
  if (lines.length === 0) return <p className={`t-body-sm ${styles.muted}`}>No values recorded.</p>;
  return (
    <pre className={`t-mono-sm ${styles.diff}`} aria-label="Changes" data-audit-diff="">
      {lines.map((line, i) => (
        <span key={i} className={styles.diffLine} data-kind={line.kind}>
          {line.kind === 'removed' ? '− ' : line.kind === 'added' ? '+ ' : '  '}
          {line.text}
        </span>
      ))}
    </pre>
  );
}

/**
 * The audit log (plan 14.2): every console action with its actor, before and after. Open a row
 * (click, or `Enter` after `j` and `k`) to see what changed.
 */
export function AuditView({ rows }: { rows: readonly AuditRow[] }) {
  const [openId, setOpenId] = useState<string | null>(null);
  const open = rows.find((row) => row.id === openId) ?? null;
  return (
    <>
      <DataTable
        label="Audit log"
        columns={COLUMNS}
        rows={rows}
        rowId={(row) => row.id}
        compact
        onOpen={(row) => setOpenId(row.id)}
        empty={{ title: 'Nothing logged.', body: 'Nothing matches that search.' }}
      />
      {open ? (
        <section className={styles.entry} aria-labelledby="audit-entry" data-audit-entry={open.id}>
          <h2 className="t-h4" id="audit-entry">
            {open.action} on {open.entity}
          </h2>
          <dl className={`t-body-sm ${styles.facts}`}>
            <dt>When</dt>
            <dd>{open.when}</dd>
            <dt>Who</dt>
            <dd>{open.who}</dd>
            <dt>Reason</dt>
            <dd>{open.reason || 'None given'}</dd>
          </dl>
          <AuditDiff before={open.before} after={open.after} />
        </section>
      ) : (
        <p className={`t-body-sm ${styles.muted}`}>
          Open an entry, with Enter or a double-click, to see what changed.
        </p>
      )}
    </>
  );
}
