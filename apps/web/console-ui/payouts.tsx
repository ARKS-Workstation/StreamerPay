'use client';

import {
  Banner,
  Button,
  Checkbox,
  DataTable,
  EmptyState,
  Icon,
  Radio,
  RadioGroup,
  StatusChip,
  TextArea,
  TextField,
  type Column,
} from '@sp/ui/components';
import {
  Banknote,
  Circle,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleDot,
  Info,
  TriangleAlert,
} from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState, type ReactNode } from 'react';

import type {
  BatchRow,
  BatchView,
  FailedRow,
  FirstPayoutRow,
  PayoutFlag,
  PayoutRow,
  StepView,
} from '../lib/payout-view';
import { consoleRequest } from './console-request';
import styles from './console.module.css';
import { FormDialog } from './form-dialog';
import metrics from './metrics.module.css';
import { confirmedRequest } from './passkey-client';
import own from './payouts.module.css';
import { useSay } from './said';

/**
 * A payout batch (plan 7.2, 7.3, 14.2): its steps, its figures, what to look into, and what a founder
 * can do with it now. Nothing here is on a shortcut, and whatever moves money goes through a dialog
 * that says exactly what happens and asks for the passkey (design 7.2, 8.2).
 */

const transfers = (count: number) => (count === 1 ? '1 transfer' : `${count} transfers`);
const pathOf = (id: string, change: string) => `/console/api/payouts/${id}/${change}`;
/** For a dialog without fields. */
const NO_FIELDS = [] as const;

const STEP_ICON = { done: CircleCheck, current: CircleDot, next: Circle } as const;

/** Draft, Approved, Exported, Paid (design 7.2). */
export function BatchSteps({ steps }: { steps: readonly StepView[] }) {
  return (
    <ol className={own.steps} aria-label="Where the batch is">
      {steps.map(({ label, state, when }) => (
        <li
          key={label}
          className={`t-body ${own.step}`}
          data-state={state}
          aria-current={state === 'current' ? 'step' : undefined}
        >
          <Icon icon={STEP_ICON[state]} size={20} />
          {label}
          {when ? <span className={`t-body-sm ${own.when}`}>{when}</span> : null}
          {state === 'done' ? <span className="sp-visually-hidden">, done</span> : null}
        </li>
      ))}
    </ol>
  );
}

/** In place of a batch, when there is none, or nobody in it. */
export function NoPayouts({ title, children }: { title: string; children: ReactNode }) {
  return (
    <EmptyState icon={Banknote} title={title}>
      {children}
    </EmptyState>
  );
}

/** The batch in figures. */
export function BatchFigures({ figures }: Pick<BatchView, 'figures'>) {
  return (
    <ul className={metrics.tiles} aria-label="The batch in short">
      {figures.map(({ label, value, note }) => (
        <li key={label} className={metrics.tile}>
          <span className="t-label">{label}</span>
          <span className="t-mono-lg">{value}</span>
          {note ? <span className={`t-body-sm ${styles.muted}`}>{note}</span> : null}
        </li>
      ))}
    </ul>
  );
}

/** While the job makes the bank file: asks for the page again and again, for a few minutes. */
function BeingMade() {
  const router = useRouter();
  const [late, setLate] = useState(false);
  useEffect(() => {
    let left = 60;
    const timer = setInterval(() => {
      left -= 1;
      if (left <= 0) {
        clearInterval(timer);
        setLate(true);
      }
      router.refresh();
    }, 3000);
    return () => clearInterval(timer);
  }, [router]);
  return (
    <p className="t-body">
      {late
        ? 'The bank file takes longer than it should. Reload this page in a few minutes to see it.'
        : 'The bank file is being made. It shows up here by itself in a moment.'}
    </p>
  );
}

interface BankFile {
  name: string;
  contentType: string;
  content: string;
}

/** Saves the file that the server gave, as a download would. */
function save({ name, contentType, content }: BankFile): void {
  const address = URL.createObjectURL(new Blob([content], { type: contentType }));
  const link = document.createElement('a');
  link.href = address;
  link.download = name;
  link.click();
  // The browser has taken it over by the next turn.
  setTimeout(() => URL.revokeObjectURL(address));
}

const REFERENCE_HELP =
  'From the bank’s confirmation. The streamers get it in the email that goes out now, to ask their own bank with.';
const NO_REFERENCE = 'Type the bank’s reference.';

type Doing = 'approve' | 'download' | 'again' | 'paid';

/** Where the batch is with our bank, and what comes next. */
function FileState({ file: { state, why, until, taken } }: Pick<BatchView, 'file'>) {
  switch (state) {
    case 'none':
      return (
        <p className="t-body">
          Once our bank has made the transfers that are left, mark them as paid.
        </p>
      );
    case 'being_made':
      return <BeingMade />;
    case 'overdue':
      return (
        <Banner
          inColumn
          level="warning"
          message="The bank file should have been here by now."
          dismissible={false}
        />
      );
    case 'failed':
      return (
        <>
          <Banner
            inColumn
            level="danger"
            message={`The bank file could not be made. ${why ?? ''}`}
            dismissible={false}
          />
          <p className="t-body">
            If one streamer stands in the way, take them out below. The others go on without them.
          </p>
        </>
      );
    case 'waiting':
      return (
        <>
          {taken ? (
            <Banner
              inColumn
              level="warning"
              message={`${taken.by} downloaded a file of this batch before, on ${taken.when}. If our bank got that one, this one pays everybody in it twice.`}
              dismissible={false}
            />
          ) : null}
          <p className="t-body">
            The bank file waits here until {until}, for one download. Import it into our bank, then
            mark the transfers as paid.
          </p>
        </>
      );
    case 'taken':
      return (
        <p className="t-body">
          {taken?.by} downloaded its bank file on {taken?.when}. Once our bank has made the
          transfers, mark them as paid.
        </p>
      );
    case 'expired':
      return (
        <p className="t-body">
          Nobody downloaded its bank file, so there is none any more. Make it again when you are
          about to take it to our bank.
        </p>
      );
  }
}

/** What is going on with the batch, and the buttons for the next step. */
export function BatchActions({ batch }: { batch: BatchView }) {
  const router = useRouter();
  const say = useSay();
  const [doing, setDoing] = useState<Doing | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const { status, name, open, file } = batch;
  if (status === 'closed') return null;

  const refresh = async () => {
    setRefreshing(true);
    const answer = await consoleRequest<{ changed: boolean }>(pathOf(batch.id, 'refresh'));
    setRefreshing(false);
    say(
      !answer.ok
        ? answer.message
        : answer.value.changed
          ? 'The draft changed. Look at the new figures.'
          : 'Nothing has changed since it was drafted.',
    );
    router.refresh();
  };
  const close = () => setDoing(null);
  const { taken } = file;
  // Being made, or waiting to be fetched, there is nothing to ask for.
  const canAsk = file.again && !['being_made', 'waiting'].includes(file.state);
  const tryAgain = file.state === 'failed' || file.state === 'overdue';

  return (
    <div className={own.doing}>
      {status === 'draft' ? (
        <>
          <p className="t-body">
            {batch.transfers === 0
              ? `It looked at what had cleared by ${batch.preparedAt}.`
              : `It pays what had cleared by ${batch.preparedAt}, and has to leave our bank by ${batch.leavesBy}. Each payout is worked out once more when you approve.`}
          </p>
          {batch.readySince > 0 ? (
            <p className="t-body" data-ready-since="">
              {batch.readySince === 1
                ? '1 streamer can be paid now who isn’t in it: you have checked their name since, or ended a hold. Refresh the draft to take them in.'
                : `${batch.readySince} streamers can be paid now who aren’t in it: you have checked their names since, or ended a hold. Refresh the draft to take them in.`}
            </p>
          ) : null}
          <div className={styles.buttonRow}>
            {batch.transfers === 0 ? null : (
              <Button variant="primary" onClick={() => setDoing('approve')}>
                Approve {transfers(batch.transfers)}
              </Button>
            )}
            <Button loading={refreshing} onClick={() => void refresh()}>
              Refresh the draft
            </Button>
          </div>
        </>
      ) : (
        <>
          <FileState file={file} />
          <div className={styles.buttonRow}>
            {file.state === 'waiting' ? (
              <Button variant="primary" onClick={() => setDoing('download')}>
                Download the bank file
              </Button>
            ) : null}
            {open.left ? (
              <Button
                variant={file.state === 'waiting' ? 'secondary' : 'primary'}
                onClick={() => setDoing('paid')}
              >
                Mark {transfers(open.transfers)} paid
              </Button>
            ) : null}
            {canAsk ? (
              <Button
                variant={open.left ? 'secondary' : 'primary'}
                onClick={() => setDoing('again')}
              >
                {tryAgain ? 'Try again' : 'Make the bank file again'}
              </Button>
            ) : null}
          </div>
        </>
      )}

      {doing === 'approve' ? (
        <FormDialog
          title={`Approve batch ${name}?`}
          description={`${transfers(batch.transfers)}, ${batch.total} in all, to the bank details that each streamer gave us. The bank file is made right after that. Until somebody downloads it, you can still take a streamer out.${
            batch.toLookAt > 0
              ? ` ${batch.toLookAt === 1 ? '1 of them has' : `${batch.toLookAt} of them have`} something to look into first.`
              : ''
          }`}
          submitLabel="Approve"
          fields={NO_FIELDS}
          reason={null}
          read={() => ({ path: pathOf(batch.id, 'approve'), body: { digest: batch.digest } })}
          about={{}}
          send={confirmedRequest}
          seesAnew="changed"
          onClose={close}
          onDone={() => say('Approved.')}
        />
      ) : null}
      {doing === 'download' ? (
        <FormDialog
          title={taken ? 'Download another bank file?' : 'Download the bank file?'}
          description={`${
            taken
              ? `${taken.by} downloaded one on ${taken.when}. If our bank got it, this one pays everybody in it twice. `
              : ''
          }It holds the names and bank details of ${open.transfers === 1 ? '1 streamer' : `${open.transfers} streamers`}, and can be downloaded once. Delete it from this computer as soon as the bank has it.`}
          submitLabel="Download"
          destructive={taken !== null}
          fields={NO_FIELDS}
          reason={null}
          read={() => ({ path: pathOf(batch.id, 'file'), body: { taken: taken?.at ?? null } })}
          about={{}}
          send={confirmedRequest}
          onClose={close}
          onDone={(content) => {
            save(content as BankFile);
            say('The bank file is among your downloads.');
          }}
        />
      ) : null}
      {doing === 'again' ? (
        <FormDialog
          title={tryAgain && !taken ? 'Try once more?' : 'Make the bank file again?'}
          description={
            taken
              ? `${taken.by} downloaded the last one on ${taken.when}. Make another only if that one never went to our bank. If it did, everybody in it is paid twice.`
              : 'Nobody has downloaded a file of this batch, so nobody can be paid twice by this.'
          }
          submitLabel={tryAgain ? 'Try again' : 'Make it again'}
          destructive={taken !== null}
          fields={NO_FIELDS}
          reason={null}
          read={() => ({ path: pathOf(batch.id, 'hand-over'), body: { taken: taken?.at ?? null } })}
          about={{}}
          send={confirmedRequest}
          onClose={close}
          onDone={() => say('The bank file is being made.')}
        />
      ) : null}
      {doing === 'paid' ? (
        <PaidDialog
          batch={batch}
          title={`Mark batch ${name} paid?`}
          what={`Mark batch ${name} paid: ${transfers(open.transfers)}, ${open.total}.`}
          payout={null}
          seen={{ transfers: open.transfers, cents: open.cents }}
          onClose={close}
          onDone={() => say(`Marked ${transfers(open.transfers)} as paid.`)}
        />
      ) : null}
    </div>
  );
}

/** Said with the first mark that shows that our bank has the batch: after it, no file can be made. */
const lastFile = ({ file }: BatchView): string =>
  file.again ? ' After this, no other bank file can be made for this batch.' : '';

/** Marks transfers as made, under the bank's reference (7.2 step 5). */
function PaidDialog({
  batch,
  title,
  what,
  payout,
  seen,
  onClose,
  onDone,
}: {
  batch: BatchView;
  title: string;
  what: string;
  /** One payout, or null for all that are still open. */
  payout: string | null;
  seen: { transfers: number; cents: string };
  onClose: () => void;
  onDone: () => void;
}) {
  return (
    <FormDialog
      title={title}
      description={`${what} Only once our bank says that the money has left. Every streamer in it gets an email.${lastFile(batch)}`}
      submitLabel="Mark paid"
      destructive
      fields={['reference']}
      reason={null}
      read={(data) => {
        const reference = String(data.get('reference') ?? '')
          .trim()
          .replace(/\s+/g, ' ');
        return reference
          ? { path: pathOf(batch.id, 'paid'), body: { payout, reference, ...seen } }
          : { errors: { reference: NO_REFERENCE } };
      }}
      about={{ invalid_request: 'reference' }}
      send={confirmedRequest}
      onClose={onClose}
      onDone={onDone}
    >
      {(errors) => (
        <TextField
          label="Bank reference"
          name="reference"
          help={REFERENCE_HELP}
          maxLength={100}
          autoComplete="off"
          {...errors.reference}
        />
      )}
    </FormDialog>
  );
}

/**
 * Takes somebody out of a batch before our bank hears of it, or says afterwards that a transfer did not
 * arrive or was not made (7.3).
 */
function FailedDialog({
  batch,
  row,
  onClose,
  onDone,
}: {
  batch: BatchView;
  row: PayoutRow;
  onClose: () => void;
  onDone: () => void;
}) {
  // One that never left for the bank cannot come back from it. Of any other a founder says which it was:
  // either way the next batch pays it again.
  const leaves = row.left === null;
  const [failure, setFailure] = useState<'returned' | 'not_sent' | null>(
    leaves ? 'not_sent' : null,
  );
  const [newDetails, setNewDetails] = useState(false);
  const { taken } = batch.file;
  const goesBack = `${row.amount} goes back to their balance, for the next batch. They get an email that says why, and what to do.`;
  return (
    <FormDialog
      title={
        leaves
          ? `Take ${row.handle} out of this batch?`
          : row.status === 'paid'
            ? `${row.handle}’s payout did not arrive after all?`
            : `${row.handle}’s payout did not arrive?`
      }
      description={
        leaves
          ? `The others go on without them. ${goesBack}`
          : `${goesBack}${failure === 'returned' ? lastFile(batch) : ''}`
      }
      submitLabel={leaves ? 'Take out' : 'Mark failed'}
      destructive
      fields={['failure', 'why', 'fee']}
      reason={null}
      read={(data) => {
        const reason = String(data.get('why') ?? '')
          .trim()
          .replace(/\s+/g, ' ');
        return failure && reason
          ? {
              path: `/console/api/payouts/failed/${row.id}`,
              body: {
                ...{ status: row.status, left: row.left },
                ...{ failure, reason, newDetails: failure === 'returned' || newDetails },
                fee: String(data.get('fee') ?? ''),
              },
            }
          : {
              errors: {
                ...(failure ? {} : { failure: 'Say which it was.' }),
                ...(reason ? {} : { why: 'Say why. They read it.' }),
              },
            };
      }}
      about={{ invalid_request: 'why', names_account: 'why', bad_fee: 'fee' }}
      send={confirmedRequest}
      onClose={onClose}
      onDone={onDone}
    >
      {(errors) => (
        <>
          {leaves ? null : (
            <RadioGroup legend="What happened" {...errors.failure}>
              <Radio
                name="failure"
                label="The bank sent it back"
                note="They have to enter their bank details again before the next payout."
                checked={failure === 'returned'}
                onChange={() => setFailure('returned')}
              />
              <Radio
                name="failure"
                label="It was not sent"
                note={`${
                  row.status === 'paid'
                    ? 'It was marked as paid by mistake.'
                    : `It was in the file that ${taken?.by ?? 'a founder'} downloaded${taken ? ` on ${taken.when}` : ''}.`
                } Make sure that our bank did not make it: the next batch pays it again.`}
                checked={failure === 'not_sent'}
                onChange={() => setFailure('not_sent')}
              />
            </RadioGroup>
          )}
          <TextArea
            label="Why"
            name="why"
            rows={3}
            maxLength={300}
            help="They read this, word for word. Never name a buyer, a country or a price, and leave out account numbers."
            {...errors.why}
          />
          {failure === 'not_sent' ? (
            <Checkbox
              label="They have to enter their bank details again"
              note="When theirs are why it could not go."
              checked={newDetails}
              onChange={(event) => setNewDetails(event.target.checked)}
            />
          ) : null}
          {leaves ? null : (
            <TextField
              label="What our bank charged us, in US dollars (optional)"
              name="fee"
              inputMode="decimal"
              help="It is ours to pay, never theirs."
              maxLength={12}
              autoComplete="off"
              {...errors.fee}
            />
          )}
        </>
      )}
    </FormDialog>
  );
}

function Flags({ flags }: { flags: readonly PayoutFlag[] }) {
  if (flags.length === 0) return null;
  return (
    <ul className={own.flags}>
      {flags.map(({ says, serious }) => (
        <li key={says} className={`t-body-sm ${own.flag}`} data-serious={serious}>
          <Icon icon={serious ? TriangleAlert : Info} size={14} />
          {says}
        </li>
      ))}
    </ul>
  );
}

/** Everybody the batch pays, what to look into first at the top. */
export function PayoutTable({ batch }: { batch: BatchView }) {
  const [asked, setAsked] = useState<{ row: PayoutRow; about: 'paid' | 'failed' } | null>(null);
  const say = useSay();
  const marking = batch.status !== 'draft';
  const columns: readonly Column<PayoutRow>[] = [
    {
      key: 'who',
      header: 'Streamer',
      render: (row) => (
        <span className={own.who}>
          <Link href={row.href} className="sp-tap">
            {row.handle}
          </Link>
          <span className={styles.muted}>{row.payee}</span>
        </span>
      ),
    },
    { key: 'amount', header: 'Amount', numeric: true, render: (row) => row.amount },
    { key: 'sales', header: 'Sales', numeric: true, render: (row) => row.sales },
    { key: 'flags', header: 'To know', render: (row) => <Flags flags={row.flags} /> },
    ...(marking
      ? ([
          {
            key: 'state',
            header: 'State',
            render: (row) =>
              row.note ? (
                <StatusChip
                  tone={row.status === 'paid' ? 'success' : 'info'}
                  label={row.note}
                  icon={row.status === 'paid' ? CircleCheck : CircleDashed}
                />
              ) : null,
          },
          {
            key: 'action',
            header: 'Action',
            render: (row) => (
              <span className={styles.buttonRow}>
                {row.status === 'exported' && row.left ? (
                  <Button size="sm" onClick={() => setAsked({ row, about: 'paid' })}>
                    Mark paid<span className="sp-visually-hidden">for {row.handle}</span>
                  </Button>
                ) : null}
                <Button size="sm" onClick={() => setAsked({ row, about: 'failed' })}>
                  {row.left ? 'Failed' : 'Take out'}
                  <span className="sp-visually-hidden">
                    {row.left ? `for ${row.handle}` : row.handle}
                  </span>
                </Button>
              </span>
            ),
          },
        ] satisfies Column<PayoutRow>[])
      : []),
  ];
  const close = () => setAsked(null);
  return (
    <>
      <DataTable
        label={`Payouts of ${batch.month}`}
        columns={columns}
        rows={batch.rows}
        rowId={(row) => row.id}
        compact
      />
      {asked?.about === 'paid' ? (
        <PaidDialog
          batch={batch}
          title={`Mark ${asked.row.handle}’s payout paid?`}
          what={`Mark ${asked.row.amount} to ${asked.row.payee} paid.`}
          payout={asked.row.id}
          seen={{ transfers: 1, cents: asked.row.cents }}
          onClose={close}
          onDone={() => say(`Marked ${asked.row.handle}’s payout as paid.`)}
        />
      ) : null}
      {asked?.about === 'failed' ? (
        <FailedDialog
          batch={batch}
          row={asked.row}
          onClose={close}
          onDone={() =>
            say(
              asked.row.left
                ? `Marked ${asked.row.handle}’s payout as failed.`
                : `Took ${asked.row.handle} out of the batch.`,
            )
          }
        />
      ) : null}
    </>
  );
}

/** Says that a transfer did arrive which is marked as failed, so that no later batch pays it again. */
function ArrivedDialog({
  row,
  mark,
  onClose,
}: {
  row: FailedRow;
  mark: NonNullable<FailedRow['mark']>;
  onClose: () => void;
}) {
  const say = useSay();
  return (
    <FormDialog
      title={`Did ${row.handle}’s payout arrive after all?`}
      description={`Only if our bank’s own list shows that the transfer was made and didn’t come back. ${row.amount} leaves their balance again, so no later batch pays it. They get an email that says so.`}
      submitLabel="Mark paid"
      destructive
      fields={['reference']}
      reason="How you know. It goes in the audit log, with your name."
      read={(data) => {
        const reference =
          mark.reference ??
          String(data.get('reference') ?? '')
            .trim()
            .replace(/\s+/g, ' ');
        return reference
          ? {
              path: `/console/api/payouts/arrived/${row.id}`,
              body: { failedAt: mark.failedAt, reference },
            }
          : { errors: { reference: NO_REFERENCE } };
      }}
      about={{ invalid_request: 'reference' }}
      send={confirmedRequest}
      onClose={onClose}
      onDone={() => say(`Marked ${row.handle}’s payout as paid.`)}
    >
      {(errors) =>
        mark.reference ? (
          <p className="t-body-sm">It was marked as paid before, under {mark.reference}.</p>
        ) : (
          <TextField
            label="Bank reference"
            name="reference"
            help={REFERENCE_HELP}
            maxLength={100}
            autoComplete="off"
            {...errors.reference}
          />
        )
      }
    </FormDialog>
  );
}

/** What did not arrive, with the bank's reason (design 7.2). */
export function FailedTable({ rows }: { rows: readonly FailedRow[] }) {
  const [asked, setAsked] = useState<FailedRow | null>(null);
  const columns: readonly Column<FailedRow>[] = [
    {
      key: 'who',
      header: 'Streamer',
      render: (row) => (
        <Link href={row.href} className="sp-tap">
          {row.handle}
        </Link>
      ),
    },
    { key: 'amount', header: 'Amount', numeric: true, render: (row) => row.amount },
    {
      key: 'what',
      header: 'What happened',
      render: (row) => <StatusChip tone="danger" label={row.what} icon={CircleAlert} />,
    },
    {
      key: 'reason',
      header: 'Why',
      render: (row) => <span className={own.reason}>{row.reason}</span>,
    },
    { key: 'when', header: 'When', when: true, render: (row) => row.when },
    // Whoever was taken out before our bank had the file cannot have been paid by it.
    ...(rows.some(({ mark }) => mark)
      ? ([
          {
            key: 'action',
            header: 'Action',
            render: (row) =>
              row.mark ? (
                <Button size="sm" onClick={() => setAsked(row)}>
                  It arrived<span className="sp-visually-hidden">for {row.handle}</span>
                </Button>
              ) : null,
          },
        ] satisfies Column<FailedRow>[])
      : []),
  ];
  return (
    <>
      <DataTable
        label="Failed transfers"
        columns={columns}
        rows={rows}
        rowId={(row) => row.id}
        compact
      />
      {asked?.mark ? (
        <ArrivedDialog row={asked} mark={asked.mark} onClose={() => setAsked(null)} />
      ) : null}
    </>
  );
}

/** First payouts that wait for a founder to look at the sales (Creator Terms 14.7). */
export function FirstPayouts({ rows }: { rows: readonly FirstPayoutRow[] }) {
  const [asked, setAsked] = useState<FirstPayoutRow | null>(null);
  const say = useSay();
  const columns: readonly Column<FirstPayoutRow>[] = [
    {
      key: 'who',
      header: 'Streamer',
      render: (row) => (
        <Link href={row.href} className="sp-tap">
          {row.handle}
        </Link>
      ),
    },
    { key: 'buyers', header: 'Buyers', numeric: true, render: (row) => row.buyers },
    { key: 'amount', header: 'Amount', numeric: true, render: (row) => row.amount },
    {
      key: 'action',
      header: 'Action',
      render: (row) => (
        <Button size="sm" onClick={() => setAsked(row)}>
          Let it go<span className="sp-visually-hidden">for {row.handle}</span>
        </Button>
      ),
    },
  ];
  return (
    <>
      <DataTable
        label="First payouts to check"
        columns={columns}
        rows={rows}
        rowId={(row) => row.creatorId}
        compact
      />
      {asked ? (
        <FormDialog
          title={`Let ${asked.handle}’s first payout go?`}
          description={`${asked.amount} so far, from ${asked.buyers === 1 ? '1 buyer' : `${asked.buyers} buyers`}. Do this only if you have looked at the sales and they are real. The next batch then pays it, and it can’t be taken back.`}
          submitLabel="Let it go"
          fields={NO_FIELDS}
          reason="What you found. It goes in the audit log, with your name."
          read={() => ({ path: `/console/api/payouts/let-go/${asked.creatorId}`, body: {} })}
          about={{}}
          send={confirmedRequest}
          onClose={() => setAsked(null)}
          onDone={() => say(`${asked.handle}’s first payout goes with the next batch.`)}
        />
      ) : null}
    </>
  );
}

const BATCH_STATE = {
  draft: { label: 'Draft', tone: 'info', icon: CircleDashed },
  approved: { label: 'Approved', tone: 'info', icon: CircleDot },
  exported: { label: 'Exported', tone: 'info', icon: CircleDot },
  closed: { label: 'Paid', tone: 'success', icon: CircleCheck },
  nobody_paid: { label: 'Paid nobody', tone: 'info', icon: CircleDashed },
} as const;

/** The batches of earlier months. */
export function BatchList({ rows }: { rows: readonly BatchRow[] }) {
  const columns: readonly Column<BatchRow>[] = [
    {
      key: 'month',
      header: 'Month',
      when: true,
      render: (row) => (
        <Link href={row.href} className="sp-tap">
          {row.month}
        </Link>
      ),
    },
    {
      key: 'state',
      header: 'State',
      render: (row) =>
        row.unconfirmed > 0 ? (
          <StatusChip
            tone="warning"
            label={`${row.unconfirmed} not confirmed`}
            icon={TriangleAlert}
          />
        ) : (
          <StatusChip {...BATCH_STATE[row.status]} />
        ),
    },
    { key: 'payouts', header: 'Transfers', numeric: true, render: (row) => row.payouts },
    { key: 'total', header: 'Total', numeric: true, render: (row) => row.total },
    { key: 'failed', header: 'Failed', numeric: true, render: (row) => row.failed },
  ];
  return (
    <DataTable
      label="Earlier batches"
      columns={columns}
      rows={rows}
      rowId={(row) => row.id}
      compact
    />
  );
}
