'use client';

import { Button, DataTable, focusFirstInvalid, TextField, type Column } from '@sp/ui/components';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, type FormEvent } from 'react';

import type { LastLook, RangeProblem, UnmatchedRow } from '../lib/reconciliation';
import styles from './console.module.css';
import metrics from './metrics.module.css';
import own from './reconciliation.module.css';
import { Said } from './said';

/** What does not add up, and the ledger for the accountant (plan 5.7, 14.2). */

/** When everything was last compared: a check that has stopped shows here. */
export function LastLooks({ looks }: { looks: readonly LastLook[] }) {
  return (
    <ul className={metrics.tiles} aria-label="When we last looked">
      {looks.map(({ label, value, note }) => (
        <li key={label} className={metrics.tile}>
          <span className="t-label">{label}</span>
          <span className="t-body">{value}</span>
          <span className={`t-body-sm ${styles.muted}`}>{note}</span>
        </li>
      ))}
    </ul>
  );
}

const COLUMNS: readonly Column<UnmatchedRow>[] = [
  {
    key: 'what',
    header: 'What',
    words: true,
    render: (row) => (
      <Link href={row.href} className="sp-tap">
        {row.what}
      </Link>
    ),
  },
  { key: 'kind', header: 'Kind', render: (row) => row.kind },
  { key: 'since', header: 'Since', when: true, render: (row) => row.since },
];

/** Each opens in the queue, where a founder reads what was found and decides. */
export function UnmatchedList({
  rows,
  checked,
}: {
  rows: readonly UnmatchedRow[];
  /** False until the checks have run for the first time. */
  checked: boolean;
}) {
  const router = useRouter();
  return (
    <DataTable
      label="What does not add up"
      columns={COLUMNS}
      rows={rows}
      rowId={(row) => row.id}
      compact
      onOpen={(row) => router.push(row.href)}
      empty={
        checked
          ? {
              title: 'Everything adds up.',
              body: 'If Stripe, an order and the ledger ever disagree, it shows up here.',
            }
          : { title: 'Nothing was checked yet.', body: 'The first check runs within the hour.' }
      }
    />
  );
}

type Errors = { from?: string; to?: string };

const PROBLEMS: Readonly<Record<RangeProblem, Errors>> = {
  days: { from: 'Choose a first and a last day.' },
  order: { to: 'Choose a last day that is not before the first.' },
  long: { to: 'Choose ten years or less.' },
};

/**
 * The days of the accountant's file, and its two kinds. A plain form, so that the browser writes the file
 * to the disk as it comes, however long it is.
 */
export function LedgerExport({
  action,
  range,
  today,
  problem,
  readTo,
}: {
  /** Where the form is posted. */
  action: string;
  /** The days that are chosen to begin with: those of last month. */
  range: { from: string; to: string };
  /** The last day that there can be something of, in UTC. */
  today: string;
  /** Why the server did not take the days that were sent. */
  problem: RangeProblem | null;
  /** How far Stripe's balance was read; null when it never was. */
  readTo: string | null;
}) {
  const form = useRef<HTMLFormElement>(null);
  const [errors, setErrors] = useState<Errors>(problem ? PROBLEMS[problem] : {});
  const [said, say] = useState('');
  useEffect(() => {
    if (form.current && Object.keys(errors).length > 0) focusFirstInvalid(form.current);
  }, [errors]);

  const check = (event: FormEvent<HTMLFormElement>) => {
    const typed = new FormData(event.currentTarget);
    const [from, to] = [String(typed.get('from') ?? ''), String(typed.get('to') ?? '')];
    // As text, days are in the order of their dates.
    const wrong = !from || !to ? PROBLEMS.days : to < from ? PROBLEMS.order : {};
    const refused = Object.keys(wrong).length > 0;
    if (refused) event.preventDefault();
    setErrors(wrong);
    say(refused ? '' : 'Your file is on its way to your downloads.');
  };

  return (
    <form
      ref={form}
      className={own.export}
      method="post"
      action={action}
      onSubmit={check}
      noValidate
    >
      <div className={own.days}>
        <TextField
          label="From"
          name="from"
          type="date"
          max={today}
          defaultValue={range.from}
          {...(errors.from ? { error: errors.from } : {})}
        />
        <TextField
          label="To"
          name="to"
          type="date"
          max={today}
          defaultValue={range.to}
          {...(errors.to ? { error: errors.to } : {})}
        />
      </div>
      <p className={`t-body-sm ${styles.muted}`}>
        Both days are included, and begin at midnight in UTC.{' '}
        {readTo
          ? `Refunds and disputes are in it up to ${readTo}, when Stripe’s balance was last read.`
          : 'Refunds and disputes are in it once Stripe’s balance was read for the first time.'}
      </p>
      <dl className={own.files}>
        <div>
          <dt className="t-label">Totals</dt>
          <dd className="t-body-sm">
            One line for each publisher and one for the whole platform: what was charged, the sales
            tax, card fees, refunds, disputes, every share and what the company bore.
          </dd>
        </div>
        <div>
          <dt className="t-label">Every posting</dt>
          <dd className="t-body-sm">
            The same amounts, with a line for each payment, refund, dispute and posting. They add up
            to the totals.
          </dd>
        </div>
      </dl>
      <div className={styles.buttonRow}>
        <Button type="submit" name="file" value="totals" variant="primary">
          Download totals
        </Button>
        <Button type="submit" name="file" value="postings">
          Download every posting
        </Button>
      </div>
      <Said text={said} after={said} />
    </form>
  );
}
