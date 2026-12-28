'use client';

import { ArrowDown, ArrowUp, ArrowUpDown, CircleAlert, Inbox, X } from 'lucide-react';
import { useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

import { Button } from './button';
import styles from './data-table.module.css';
import { EmptyState, Skeleton } from './display';
import { Icon } from './icon';
import { IconButton } from './icon-button';

/**
 * The console's data table (design 7.2, 8.2): a sticky header, 40px rows (32 compact), no zebra
 * stripes, hover on surface-2, a 2px accent bar on selected rows, numbers right-aligned in mono,
 * sortable headers with `aria-sort`, and filters as removable chips above it. From the keyboard:
 * `j`/`k` (or the arrows) move between rows, Enter opens one, `x` selects it. Empty, loading
 * (skeleton rows) and error (with Retry) states.
 */
export interface Column<Row> {
  key: string;
  header: string;
  render: (row: Row) => ReactNode;
  /** Right-aligned mono (amounts, counts). */
  numeric?: boolean;
  /** A date or a time: stays on one line, however narrow the table. */
  when?: boolean;
  /** A sentence: on a phone the table scrolls sideways, rather than break it into bits. */
  words?: boolean;
  sortable?: boolean;
}

export type SortDirection = 'ascending' | 'descending';

export function DataTable<Row>({
  label,
  columns,
  rows,
  rowId,
  status = 'ready',
  compact = false,
  sort,
  onSortChange,
  selected,
  onSelectedChange,
  onOpen,
  onRetry,
  empty = { title: 'Nothing here.', body: 'Nothing matches these filters.' },
  error = 'The table could not load.',
  filters,
}: {
  /** What the table lists, for assistive tech. */
  label: string;
  columns: readonly Column<Row>[];
  rows: readonly Row[];
  rowId: (row: Row) => string;
  status?: 'ready' | 'loading' | 'error';
  compact?: boolean;
  sort?: { key: string; direction: SortDirection };
  onSortChange?: (sort: { key: string; direction: SortDirection }) => void;
  selected?: ReadonlySet<string>;
  onSelectedChange?: (selected: Set<string>) => void;
  onOpen?: (row: Row) => void;
  onRetry?: () => void;
  empty?: { title: string; body: string; action?: ReactNode };
  error?: string;
  filters?: readonly { label: string; onRemove: () => void }[];
}) {
  const [active, setActive] = useState(0);
  const body = useRef<HTMLTableSectionElement>(null);

  const focusRow = (index: number) => {
    const next = Math.max(0, Math.min(rows.length - 1, index));
    setActive(next);
    body.current?.querySelectorAll<HTMLTableRowElement>('tr[data-row]')[next]?.focus();
  };
  const toggle = (id: string) => {
    if (!onSelectedChange) return;
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    onSelectedChange(next);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTableRowElement>, row: Row, index: number) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    // Only the row's own keys: a button in it has its Enter, and a dialog that opens from it (whose
    // events React brings here too) every letter that is typed there.
    if (event.target !== event.currentTarget) return;
    if (event.key === 'j' || event.key === 'ArrowDown') focusRow(index + 1);
    else if (event.key === 'k' || event.key === 'ArrowUp') focusRow(index - 1);
    else if (event.key === 'Enter') onOpen?.(row);
    else if (event.key === 'x') toggle(rowId(row));
    else return;
    event.preventDefault();
  };
  const sortBy = (key: string) => {
    const direction: SortDirection =
      sort?.key === key && sort.direction === 'ascending' ? 'descending' : 'ascending';
    onSortChange?.({ key, direction });
  };

  return (
    <div className={styles.wrap}>
      {filters && filters.length > 0 ? (
        <ul className={styles.filters} aria-label="Filters">
          {filters.map((filter) => (
            <li key={filter.label} className={`t-body-sm ${styles.filter}`}>
              {filter.label}
              <IconButton
                icon={X}
                label={`Remove filter ${filter.label}`}
                size="sm"
                onClick={filter.onRemove}
              />
            </li>
          ))}
        </ul>
      ) : null}
      <div
        className={styles.scroll}
        {...(status === 'ready' && rows.length > 0
          ? {}
          : // No row to focus, so the area itself is: a wide table still scrolls by keyboard.
            { role: 'region', 'aria-label': label, tabIndex: 0 })}
      >
        <table
          className={[styles.table, compact ? styles.compact : ''].filter(Boolean).join(' ')}
          aria-label={label}
          aria-busy={status === 'loading' || undefined}
        >
          <thead>
            <tr>
              {columns.map((column) => {
                const sorted = sort?.key === column.key ? sort.direction : undefined;
                return (
                  <th
                    key={column.key}
                    scope="col"
                    className={`t-label ${column.numeric ? styles.end : ''}`}
                    aria-sort={column.sortable ? (sorted ?? 'none') : undefined}
                  >
                    {column.sortable ? (
                      <button
                        type="button"
                        className={styles.sort}
                        onClick={() => sortBy(column.key)}
                      >
                        {column.header}
                        <Icon
                          icon={
                            sorted === 'ascending'
                              ? ArrowUp
                              : sorted === 'descending'
                                ? ArrowDown
                                : ArrowUpDown
                          }
                          size={16}
                        />
                      </button>
                    ) : (
                      column.header
                    )}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody ref={body}>
            {status === 'loading'
              ? [0, 1, 2].map((i) => (
                  <tr key={`skeleton-${i}`} aria-hidden="true">
                    {columns.map((column) => (
                      <td key={column.key}>
                        <Skeleton className={styles.skeletonCell} />
                      </td>
                    ))}
                  </tr>
                ))
              : null}
            {status === 'error' ? (
              <tr>
                <td colSpan={columns.length} className={styles.state}>
                  <span className={`t-body ${styles.error}`} role="alert">
                    <Icon icon={CircleAlert} size={16} />
                    {error}
                    {onRetry ? (
                      <Button size="sm" onClick={onRetry}>
                        Retry
                      </Button>
                    ) : null}
                  </span>
                </td>
              </tr>
            ) : null}
            {status === 'ready' && rows.length === 0 ? (
              <tr>
                <td colSpan={columns.length} className={styles.state}>
                  <EmptyState icon={Inbox} title={empty.title} action={empty.action}>
                    {empty.body}
                  </EmptyState>
                </td>
              </tr>
            ) : null}
            {status === 'ready'
              ? rows.map((row, index) => {
                  const id = rowId(row);
                  const isSelected = selected?.has(id) ?? false;
                  return (
                    <tr
                      key={id}
                      data-row={id}
                      className={styles.row}
                      tabIndex={index === active ? 0 : -1}
                      aria-selected={onSelectedChange ? isSelected : undefined}
                      onKeyDown={(event) => onKeyDown(event, row, index)}
                      onFocus={() => setActive(index)}
                      onDoubleClick={() => onOpen?.(row)}
                    >
                      {columns.map((column) => (
                        <td
                          key={column.key}
                          className={`t-body-sm ${column.numeric ? `${styles.end} ${styles.numeric}` : ''} ${column.when ? styles.when : ''} ${column.words ? styles.words : ''}`}
                        >
                          {column.render(row)}
                        </td>
                      ))}
                    </tr>
                  );
                })
              : null}
          </tbody>
        </table>
      </div>
    </div>
  );
}
