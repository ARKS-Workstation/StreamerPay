'use client';

import {
  Button,
  CodeChip,
  CopyBlock,
  CopyField,
  DataTable,
  MilestoneCard,
  Money,
  MoneyStateChip,
  PositionPicker,
  StreamerSafeProvider,
  useStreamerSafe,
  type Column,
  type MoneyState,
  type PositionTarget,
  type SortDirection,
} from '@sp/ui/components';
import { CircleCheck, EyeOff, LockOpen } from 'lucide-react';
import { useMemo, useState } from 'react';

import styles from './design.module.css';

/** The shared product components (design 7.2, 8.1), per theme panel. */
const STATES: { state: MoneyState; explanation: string }[] = [
  { state: 'pending', explanation: 'In the 14-day refund window. Clears on 26 Jan.' },
  { state: 'reserved', explanation: 'Counts toward your first payout once it is 30 days old.' },
  { state: 'held', explanation: "We're running a check. Nothing to do unless we email you." },
  { state: 'cleared', explanation: 'Yours. It goes out with your next payout.' },
  { state: 'in_payout', explanation: 'On its way in the 1 Feb batch.' },
  { state: 'paid', explanation: 'Sent on 2 Feb. Bank reference SP-2027-02-118.' },
  { state: 'reversed', explanation: 'The buyer got a refund, so this sale was cancelled.' },
];

interface Sale {
  id: string;
  game: string;
  date: string;
  state: MoneyState;
  cents: bigint;
}

const SALES: Sale[] = [
  { id: 's1', game: 'Horror', date: '12 Jan', state: 'cleared', cents: 762n },
  { id: 's2', game: 'Cozy', date: '14 Jan', state: 'pending', cents: 508n },
  { id: 's3', game: 'SZR racing', date: '15 Jan', state: 'held', cents: 1204n },
  { id: 's4', game: 'Horror', date: '16 Jan', state: 'reversed', cents: -762n },
];

const PLACES: readonly PositionTarget<string>[] = [
  { value: 'top_left', label: 'Top left', row: 'top', column: 'left' },
  { value: 'top_center', label: 'Top center', row: 'top', column: 'center' },
  { value: 'top_right', label: 'Top right', row: 'top', column: 'right' },
  { value: 'bottom_left', label: 'Bottom left', row: 'bottom', column: 'left' },
  { value: 'bottom_right', label: 'Bottom right', row: 'bottom', column: 'right' },
];

/** The position picker with a place that is taken, and with corners only and none picked yet. */
function Pickers() {
  const [alertAt, setAlertAt] = useState('top_center');
  const [corner, setCorner] = useState<string | null>(null);
  const part = (words: string) => <span className="t-body-sm">{words}</span>;
  return (
    <div className={styles.pickers}>
      <PositionPicker
        label="Where alerts show"
        targets={PLACES}
        value={alertAt}
        onChange={setAlertAt}
        part={part('Alert')}
        other={{ at: 'top_right', says: 'The counter is here', part: part('Counter') }}
      />
      <PositionPicker
        label="Where the badge shows"
        targets={PLACES.filter(({ column }) => column !== 'center')}
        value={corner}
        onChange={setCorner}
        part={part('Badge')}
      />
    </div>
  );
}

function SafeToggle() {
  const safe = useStreamerSafe();
  return (
    <Button
      icon={EyeOff}
      aria-pressed={safe.on}
      onClick={() => safe.setOn(!safe.on)}
      data-safe-toggle=""
    >
      {safe.on ? 'Streamer-safe on' : 'Streamer-safe'}
    </Button>
  );
}

function SalesTable({ theme }: { theme: string }) {
  const [sort, setSort] = useState<{ key: string; direction: SortDirection }>({
    key: 'date',
    direction: 'ascending',
  });
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [opened, setOpened] = useState<string | null>(null);
  const rows = useMemo(() => {
    const sorted = [...SALES].sort((a, b) => {
      const order =
        sort.key === 'amount'
          ? Number(a.cents - b.cents)
          : sort.key === 'game'
            ? a.game.localeCompare(b.game)
            : a.id.localeCompare(b.id);
      return sort.direction === 'ascending' ? order : -order;
    });
    return sorted;
  }, [sort]);
  const columns: Column<Sale>[] = [
    { key: 'game', header: 'Game', render: (r) => r.game, sortable: true },
    { key: 'date', header: 'Date', render: (r) => r.date, sortable: true },
    { key: 'state', header: 'State', render: (r) => <MoneyStateChip state={r.state} /> },
    {
      key: 'amount',
      header: 'Amount',
      render: (r) => <Money cents={r.cents} />,
      numeric: true,
      sortable: true,
    },
  ];
  return (
    <div data-sales-table={theme}>
      <DataTable
        label={`Sales (${theme})`}
        columns={columns}
        rows={rows}
        rowId={(r) => r.id}
        sort={sort}
        onSortChange={setSort}
        selected={selected}
        onSelectedChange={setSelected}
        onOpen={(row) => setOpened(row.id)}
        filters={[{ label: 'Last 30 days', onRemove: () => undefined }]}
      />
      <p className="t-body-sm" data-opened="">
        {opened ? `Opened ${opened}` : 'j and k move, Enter opens, x selects.'}
      </p>
    </div>
  );
}

export function ProductGallery({ theme }: { theme: string }) {
  return (
    <StreamerSafeProvider>
      <div className={styles.productGallery} data-product-gallery={theme}>
        <SafeToggle />
        <div className={styles.row}>
          <Money cents={120_450n} size="mono-display" />
          <Money cents={762n} size="mono-xl" />
          <Money cents={2500n} size="mono-lg" />
          <Money cents={0n} />
        </div>
        <Money
          cents={-420n}
          size="mono-lg"
          negativeNote="Your balance is below zero after a refund on a sale we'd already paid you for. We'll take it out of your next earnings. We never take money from your bank."
        />
        <div className={styles.row}>
          {STATES.map((s) => (
            <MoneyStateChip key={s.state} state={s.state} explanation={s.explanation} />
          ))}
        </div>
        <div className={styles.row}>
          <CodeChip code="MAYA" shortcut="c" />
          <CodeChip code="MAYA" size="mono-lg" />
        </div>
        <CopyField label="Link for Horror" value="streamerpay.example/games/horror?code=MAYA" />
        <CopyField label="Overlay URL" value="streamerpay.example/o#k3y5ecr3tt0k3nf0rd3m0" secret />
        <Pickers />
        <CopyBlock
          label="Description for Horror"
          value={
            'Get Horror for less with code MAYA. I earn a commission when you buy with my code.\nhttps://streamerpay.example/games/horror?code=MAYA&s=youtube'
          }
        />
        <SalesTable theme={theme} />
        <div className={styles.row}>
          <MilestoneCard
            icon={CircleCheck}
            title="First sale cleared."
            onClose={() => undefined}
            stays
          >
            <Money cents={1270n} /> is yours. GG.
          </MilestoneCard>
          <MilestoneCard
            icon={LockOpen}
            title="3 at once."
            action={
              <a href="#layers-title" className="sp-tap">
                See your unlocks
              </a>
            }
            onClose={() => undefined}
            stays
          >
            Your link is live. Invites unlocked. First sale.
          </MilestoneCard>
        </div>
      </div>
    </StreamerSafeProvider>
  );
}
