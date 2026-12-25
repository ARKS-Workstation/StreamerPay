'use client';

import {
  Button,
  ButtonLink,
  Checkbox,
  CopyBlock,
  DataTable,
  Dialog,
  SelectField,
  StatusChip,
  type Column,
} from '@sp/ui/components';
import {
  ArrowUpCircle,
  CircleAlert,
  CircleCheck,
  CircleX,
  Clock,
  FileX,
  RadioTower,
} from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useId, useState } from 'react';

import type { Ends, LiveRow, ReleaseRow } from '../lib/release-view';
import styles from './console.module.css';
import { consoleRequest } from './console-request';
import { ReasonDialog } from './reason-dialog';
import { releaseCommand, type LiveChange } from './release-commands';
import releases from './releases.module.css';

/** The game with its dot, the version, and whether everyone has to have it. */
function Release({
  row,
  note,
}: {
  row: Pick<ReleaseRow, 'slug' | 'title' | 'version' | 'required'>;
  note?: string;
}) {
  return (
    <span className={releases.release}>
      <span className={releases.name}>
        <span className={releases.dot} data-game={row.slug} aria-hidden="true" />
        <span>
          {row.title} <span className="t-mono-sm">{row.version}</span>
        </span>
        {row.required ? <StatusChip tone="info" label="Required" icon={ArrowUpCircle} /> : null}
      </span>
      {note ? <span className={`t-body-sm ${styles.muted}`}>{note}</span> : null}
    </span>
  );
}

const ENDS = {
  soon: { tone: 'warning', label: 'Ends soon', icon: Clock },
  over: { tone: 'danger', label: 'Expired', icon: CircleX },
} as const;

/** The day a manifest expires, and what follows from it. */
function GoodUntil({ ends, note }: { ends: Ends | null; note?: string | null }) {
  return (
    <span className={releases.stack}>
      {ends ? <span data-when="">{ends.day}</span> : <span>Unknown</span>}
      {ends && ends.state !== 'fine' ? <StatusChip {...ENDS[ends.state]} /> : null}
      {note ? <span className={`t-body-sm ${styles.muted}`}>{note}</span> : null}
    </span>
  );
}

/**
 * What the players of each game, system and channel have now (plan 8.4, 14.2), until when its
 * manifest is good, and what a founder can have `release-cli` do about it.
 */
export function LiveReleases({
  rows,
  signingKey,
}: {
  rows: readonly LiveRow[];
  /** The ID of the release key that signs now. */
  signingKey: string | null;
}) {
  const [changing, setChanging] = useState<LiveRow | null>(null);
  const columns: readonly Column<LiveRow>[] = [
    { key: 'release', header: 'Release', render: (row) => <Release row={row} /> },
    { key: 'target', header: 'For', render: (row) => row.target },
    { key: 'since', header: 'Since', when: true, render: (row) => row.since },
    {
      key: 'ends',
      header: 'Manifest good until',
      render: (row) => <GoodUntil ends={row.ends} note={row.warning} />,
    },
    {
      key: 'action',
      header: 'Action',
      // `release-cli` signs nothing again that our keys did not sign.
      render: (row) =>
        row.ends ? (
          <Button
            size="sm"
            aria-label={`Change ${row.title} for ${row.target}`}
            onClick={() => setChanging(row)}
          >
            Change
          </Button>
        ) : null,
    },
  ];
  return (
    <>
      <DataTable label="What players have" columns={columns} rows={rows} rowId={(row) => row.id} />
      {changing ? (
        <ChangeDialog row={changing} signingKey={signingKey} onClose={() => setChanging(null)} />
      ) : null}
    </>
  );
}

/** What can be done, by the value of its option. */
const BACK = 'back:';

function ChangeDialog({
  row,
  signingKey,
  onClose,
}: {
  row: LiveRow;
  signingKey: string | null;
  onClose: () => void;
}) {
  const options = [
    ...(row.required
      ? []
      : [{ value: 'require', label: `Have everyone update to ${row.version}` }]),
    { value: 'renew', label: `Give ${row.version} another year` },
    ...row.earlier.map(({ version, formerKey }) => ({
      value: `${BACK}${version}`,
      label: formerKey ? `Go back to ${version} (trusts a former key)` : `Go back to ${version}`,
    })),
  ];
  // What the row warns about, if it does.
  const [chosen, setChosen] = useState(row.warning ? 'renew' : (options[0]?.value ?? 'renew'));
  const [required, setRequired] = useState(false);
  const back = chosen.startsWith(BACK);
  const to = chosen.slice(BACK.length);
  const formerKey = back && row.earlier.some((had) => had.version === to && had.formerKey);
  const change: LiveChange = back
    ? { kind: 'back', to, required }
    : { kind: chosen === 'require' ? 'require' : 'renew' };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={`Change ${row.title} for ${row.target}`}
      description="The release key signs this, and it is not here. Run the command where the key may be opened. Then publish the new release on this page."
      footer={
        <Button variant="primary" onClick={onClose}>
          Done
        </Button>
      }
    >
      <SelectField
        label="What should happen"
        options={options}
        value={chosen}
        onChange={(event) => setChosen(event.target.value)}
      />
      {back ? (
        <Checkbox
          label="Required"
          note="Whoever has another version must change before they play on."
          checked={required}
          onChange={(event) => setRequired(event.target.checked)}
        />
      ) : null}
      {formerKey ? (
        <p className="t-body-sm">
          This build still takes updates that a former release key signed. If somebody else may have
          that key, do not go back to it: mend the build and publish it as a new version.
          release-cli says what to add if you have to.
        </p>
      ) : null}
      <CopyBlock label="the command" value={releaseCommand(row, change, signingKey)} />
      <p className={`t-body-sm ${styles.muted}`}>
        Put the folder that holds the key in front of its file name.
      </p>
    </Dialog>
  );
}

const FILE = {
  unchecked: { tone: 'info', label: 'Checking', icon: Clock },
  checked: { tone: 'success', label: 'Checked', icon: CircleCheck },
  missing: { tone: 'danger', label: 'Missing', icon: FileX },
  different: { tone: 'danger', label: 'Wrong file', icon: CircleAlert },
} as const;

/** Seconds between looks at the page while a file is being checked, and how often it looks. */
const LOOK_SECONDS = 15;
const LOOKS = 40;

/** Reads the page again while a file is being checked, for ten minutes, unless a dialog is open. */
function useLooking(waiting: boolean): void {
  const router = useRouter();
  useEffect(() => {
    if (!waiting) return;
    let looks = 0;
    const timer = setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      looks += 1;
      if (looks >= LOOKS) clearInterval(timer);
      router.refresh();
    }, LOOK_SECONDS * 1000);
    return () => clearInterval(timer);
  }, [waiting, router]);
}

/** The table's name. */
const REGISTERED = 'Registered releases';

/**
 * Every release that `release-cli` registered, the newest first: whether its file was found to be
 * the one that was signed, until when its manifest is good, and where it stands. One that is ready
 * can be published, with a reason.
 */
export function RegisteredReleases({ rows }: { rows: readonly ReleaseRow[] }) {
  const router = useRouter();
  const [publishing, setPublishing] = useState<ReleaseRow | null>(null);
  const [published, setPublished] = useState<ReleaseRow | null>(null);
  useLooking(!publishing && rows.some((row) => row.refused === 'unchecked'));
  // The button that was pressed goes away with the refresh, so the keyboard moves to its row: the one
  // in this table, since what was published stands among what players have as well.
  useEffect(() => {
    if (!published || document.activeElement !== document.body) return;
    document
      .querySelector<HTMLElement>(`[aria-label="${REGISTERED}"] tr[data-row="${published.id}"]`)
      ?.focus();
  }, [rows, published]);

  const columns: readonly Column<ReleaseRow>[] = [
    {
      key: 'release',
      header: 'Release',
      render: (row) => <Release row={row} note={`Number ${row.number}, ${row.registered}`} />,
    },
    { key: 'target', header: 'For', render: (row) => row.target },
    { key: 'file', header: 'File', render: (row) => <StatusChip {...FILE[row.file]} /> },
    {
      key: 'ends',
      header: 'Manifest good until',
      render: (row) => <GoodUntil ends={row.ends} />,
    },
    {
      key: 'state',
      header: 'State',
      render: (row) => <State row={row} onPublish={() => setPublishing(row)} />,
    },
  ];
  return (
    <>
      <DataTable
        label={REGISTERED}
        columns={columns}
        rows={rows}
        rowId={(row) => row.id}
        empty={{
          title: 'No releases yet.',
          body: 'release-cli uploads a build and signs it. It asks for a release token, which you make under Account.',
          action: <ButtonLink href="/console/account">Open Account</ButtonLink>,
        }}
      />
      <PublishDialog
        row={publishing}
        onClose={() => setPublishing(null)}
        onPublished={(row) => {
          setPublished(row);
          router.refresh();
        }}
        onRefused={() => router.refresh()}
      />
      <span className="sp-visually-hidden" role="status">
        {published ? `${published.title} ${published.version} is published.` : ''}
      </span>
    </>
  );
}

function State({ row, onPublish }: { row: ReleaseRow; onPublish: () => void }) {
  if (row.offer) {
    return (
      <Button
        size="sm"
        aria-label={`Publish ${row.title} ${row.version} for ${row.target}`}
        onClick={onPublish}
      >
        Publish
      </Button>
    );
  }
  const muted = `t-body-sm ${styles.muted}`;
  return (
    <span className={releases.stack}>
      {row.state === 'live' ? <StatusChip tone="success" label="Live" icon={RadioTower} /> : null}
      {row.state === 'replaced' ? <span>Replaced</span> : null}
      {row.state === 'passed' ? <span>Passed over</span> : null}
      {row.published ? <span className={muted}>Published {row.published}</span> : null}
      {row.state === 'passed' ? <span className={muted}>Players have a later one.</span> : null}
      {row.why ? <span className="t-body-sm">{row.why}</span> : null}
    </span>
  );
}

function PublishDialog({
  row,
  onClose,
  onPublished,
  onRefused,
}: {
  row: ReleaseRow | null;
  onClose: () => void;
  onPublished: (row: ReleaseRow) => void;
  onRefused: () => void;
}) {
  const notesId = useId();
  const offer = row?.offer;
  return (
    <ReasonDialog
      open={Boolean(offer)}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={offer?.title ?? ''}
      restatement={offer?.says.join(' ') ?? ''}
      confirmLabel={offer?.confirm ?? ''}
      onConfirm={async (reason) => {
        if (!row || !offer) return undefined;
        const answer = await consoleRequest(`/console/api/releases/${row.id}/publish`, {
          reason,
          replaces: offer.replaces,
        });
        if (answer.ok) {
          onPublished(row);
          return undefined;
        }
        onRefused();
        return answer.message;
      }}
    >
      {row && offer ? (
        <>
          <div className={releases.block}>
            <h3 id={notesId} className="t-label">
              What players read
            </h3>
            {/* It scrolls when it is long, so the keyboard has to get there. */}
            <p
              className={`t-body ${releases.notes}`}
              role="group"
              aria-labelledby={notesId}
              tabIndex={0}
            >
              {offer.notes}
            </p>
          </div>
          <dl className={`t-body-sm ${styles.facts}`}>
            <dt>For</dt>
            <dd>{row.target}</dd>
            <dt>Size</dt>
            <dd>{offer.size}</dd>
            <dt>Oldest version that still plays</dt>
            <dd>{offer.oldest}</dd>
            <dt>Manifest good until</dt>
            <dd data-when="">{row.ends?.day}</dd>
            <dt>Number</dt>
            <dd>{offer.number}</dd>
            <dt>SHA-256</dt>
            <dd className="t-mono-sm">{offer.sha256}</dd>
          </dl>
        </>
      ) : null}
    </ReasonDialog>
  );
}
