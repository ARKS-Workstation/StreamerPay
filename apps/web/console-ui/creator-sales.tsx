'use client';

import type { SaleView } from '@sp/db';
import { whatTheyPay, whichSales } from '@sp/emails/sale-names';
import {
  Button,
  Checkbox,
  DataTable,
  ProblemText,
  SelectField,
  type Column,
} from '@sp/ui/components';
import { useState } from 'react';

import type { NoticeView } from '../chrome/notice-words';
import { TAKEN_FOR, type TakenFor } from '../chrome/sale-copy';
import type { SaleNotice, SaleNotices, SaleRow } from '../lib/creator-sales';
import styles from './console.module.css';
import { TheyRead } from './creator-actions';
import own from './creators.module.css';
import { FormDialog } from './form-dialog';
import { Said } from './said';

/**
 * A streamer's sales (plan 13; Creator Terms 8.4, 8.6, 27.2): a founder picks some and credits them,
 * holds them, lets them go or takes them back, all of them with one reason and one notice.
 */

/** When it was paid is what a sale is picked by; the rest says whether it should be. */
const columns = (
  picked: ReadonlySet<string>,
  pick: (id: string) => void,
): readonly Column<SaleRow>[] => [
  {
    key: 'paid',
    header: 'Paid',
    when: true,
    render: ({ id, paid }) => (
      <Checkbox small label={paid} checked={picked.has(id)} onChange={() => pick(id)} />
    ),
  },
  { key: 'game', header: 'Game', render: (row) => row.game },
  { key: 'gets', header: 'They get', numeric: true, render: (row) => row.gets },
  { key: 'signs', header: 'What to know', words: true, render: (row) => row.signs },
];

type Act = 'credit' | 'take' | 'hold' | 'release';

interface ActWords {
  /** The last part of the change's address. */
  path: string;
  button: string;
  says: string;
  done: (sales: string) => string;
  destructive?: boolean;
}

const ACTS: Readonly<Record<Act, ActWords>> = {
  credit: {
    path: 'credit-sales',
    button: 'Credit',
    says: 'They get what they would have earned, and so does whoever invited them. A sale whose money went back to the buyer pays nothing until it comes to us again. No check takes it back again.',
    done: (sales) => `Credited ${sales}.`,
  },
  take: {
    path: 'take-sales-back',
    button: 'Take back',
    says: 'The commission goes to the game’s publisher, and a referral share to the platform. What they were paid already comes off their next payout. The buyers keep their games, and nobody is refunded.',
    done: (sales) => `Took back ${sales}.`,
    destructive: true,
  },
  hold: {
    path: 'hold-sales',
    button: 'Put on hold',
    says: 'What they pay waits while you look into them: we promise to finish within 30 days (Creator Terms 27.12). The streamer sees the hold on their dashboard, and a flag goes into the queue.',
    done: (sales) => `Put ${sales} on hold.`,
  },
  release: {
    path: 'release-sales',
    button: 'Release',
    says: 'Nothing was wrong. They clear and pay as usual once nothing else holds them: a card that was reported stolen has a flag of its own in the queue.',
    done: (sales) => `Released ${sales}.`,
  },
};

const ACTS_OF: Readonly<Record<SaleView, readonly Act[]>> = {
  credited: ['hold', 'take'],
  held: ['release', 'take'],
  nobody: ['credit'],
};

/** A notice with the picked sales in it, as the server puts them there. */
function withSales({ one, several }: SaleNotice, sales: readonly SaleRow[]): NoticeView {
  const fill = (text: string) =>
    text
      .replaceAll('[[which]]', () => whichSales(sales))
      .replaceAll('[[count]]', String(sales.length))
      .replaceAll('[[pays]]', () => whatTheyPay(sales));
  const { subject, body } = sales.length === 1 ? one : several;
  return { subject: fill(subject), body: fill(body) };
}

export function CreatorSales({
  creatorId,
  view,
  rows,
  notices,
}: {
  creatorId: string;
  view: SaleView;
  rows: readonly SaleRow[];
  notices: SaleNotices;
}) {
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [act, setAct] = useState<Act | null>(null);
  const [why, setWhy] = useState<TakenFor | ''>('');
  const [said, setSaid] = useState('');
  const [none, setNone] = useState(false);
  // What is no longer in the list, since it was dealt with, is not picked any more.
  const sales = rows.filter(({ id }) => picked.has(id));
  const which = sales.length > 0 ? whichSales(sales) : '';
  const words = act && ACTS[act];
  const notice =
    act === 'credit' ? notices.credited : act === 'take' && why ? notices.takenBack[why] : null;

  const pick = (next: ReadonlySet<string>) => {
    setPicked(next);
    setNone(false);
  };
  const open = (next: Act) => {
    setNone(sales.length === 0);
    if (sales.length === 0) return;
    setSaid('');
    setWhy('');
    setAct(next);
  };
  return (
    <>
      <DataTable
        label="Sales"
        columns={columns(picked, (id) => {
          const next = new Set(picked);
          if (!next.delete(id)) next.add(id);
          pick(next);
        })}
        rows={rows}
        rowId={(row) => row.id}
        compact
        selected={picked}
        onSelectedChange={pick}
        empty={{
          title: 'None here.',
          body:
            view === 'credited'
              ? 'A sale with one of their codes shows up here.'
              : view === 'held'
                ? 'Sales that you put on hold show up here.'
                : 'Orders that count as their own purchase, or that were fraud, show up here.',
        }}
      />
      {rows.length > 0 ? (
        <div className={styles.section}>
          <p className="t-body-sm" aria-live="polite">
            {sales.length === 0
              ? 'Pick sales in the list, and then what to do with them.'
              : `${sales.length} picked.`}
          </p>
          <div className={styles.buttonRow}>
            {ACTS_OF[view].map((one) => (
              <Button key={one} onClick={() => open(one)}>
                {ACTS[one].button}
              </Button>
            ))}
          </div>
          {none ? <ProblemText role="alert">Pick at least one sale first.</ProblemText> : null}
        </div>
      ) : null}
      <Said text={said} after={rows} />
      {act && words ? (
        <FormDialog
          title={`${words.button}: ${sales.length} ${sales.length === 1 ? 'sale' : 'sales'}`}
          description={words.says}
          submitLabel={words.button}
          destructive={words.destructive ?? false}
          fields={['why']}
          read={() =>
            act === 'take' && !why
              ? { errors: { why: 'Pick one.' } }
              : {
                  path: `/console/api/creators/${creatorId}/${words.path}`,
                  body: {
                    orderIds: sales.map(({ id }) => id),
                    ...(act === 'take' ? { why } : {}),
                  },
                }
          }
          about={{}}
          reason={
            notice || act === 'take'
              ? 'Goes in the audit log, with your name. The streamer does not read it.'
              : 'Goes in the audit log, with your name.'
          }
          preview={
            notice && sales.length > 0 ? <TheyRead notice={withSales(notice, sales)} /> : null
          }
          onClose={() => setAct(null)}
          onDone={() => {
            setSaid(words.done(which));
            setPicked(new Set());
          }}
        >
          {(errors) => (
            <>
              <p className={`t-body-sm ${own.written}`}>
                {which.charAt(0).toUpperCase() + which.slice(1)}.
              </p>
              {act === 'take' ? (
                <SelectField
                  label="What was it?"
                  name="why"
                  value={why}
                  options={[{ value: '', label: 'Pick one' }, ...TAKEN_FOR]}
                  onChange={(event) => setWhy(event.target.value as TakenFor | '')}
                  {...errors.why}
                />
              ) : null}
            </>
          )}
        </FormDialog>
      ) : null}
    </>
  );
}
