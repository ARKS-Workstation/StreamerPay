'use client';

import { Button, DataTable, StatusChip, type Column } from '@sp/ui/components';
import { CircleSlash } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';

import styles from './console.module.css';
import pages from './page-takedowns.module.css';
import { consolePost } from './console-request';
import { ReasonDialog } from './reason-dialog';

/** Something on a creator's page that a founder can take down, as the page loads it. */
export interface PagePartRow {
  part: 'page' | 'picture' | 'video';
  /** The video's ID on YouTube; null for the others. */
  videoId: string | null;
  /** "The whole page", "The picture", or the video's title. */
  label: string;
  /** When a video was published. */
  published: string | null;
  /** Why it is down and since when; null while it shows. */
  down: { why: string; since: string } | null;
}

/** What a dialog asks, and what happens then. */
interface Question {
  title: string;
  what: string;
}

/** The two questions about each part of `name`'s page: taking it down, and putting it back. */
function questionsAbout(
  { part, label }: PagePartRow,
  name: string,
  address: string,
): { down: Question; back: Question } {
  switch (part) {
    case 'page':
      return {
        down: {
          title: `Take down ${name}’s page?`,
          what: `Nobody can open ${address} until a founder puts it back. The code goes on working in every other link.`,
        },
        back: { title: `Put ${name}’s page back?`, what: `Everyone can open ${address} again.` },
      };
    case 'picture':
      return {
        down: {
          title: `Take down ${name}’s picture?`,
          what: 'The page and its previews show the first letter of the name instead, also when the channel gets a new picture.',
        },
        back: {
          title: `Put ${name}’s picture back?`,
          what: 'The page and its previews show the channel’s picture again.',
        },
      };
    case 'video':
      return {
        down: {
          title: 'Take down this video?',
          what: `${name}’s page no longer shows “${label}”. It stays on YouTube.`,
        },
        back: {
          title: 'Put this video back?',
          what: `${name}’s page shows “${label}” again while it is one of the latest.`,
        },
      };
  }
}

/** Each part of a creator's page, with the button that takes it down or puts it back. */
export function PageParts({
  handle,
  name,
  address,
  parts,
}: {
  handle: string;
  name: string;
  address: string;
  parts: readonly PagePartRow[];
}) {
  const router = useRouter();
  const [doing, setDoing] = useState<PagePartRow | null>(null);
  const question = doing && questionsAbout(doing, name, address)[doing.down ? 'back' : 'down'];
  return (
    <>
      <ul className={styles.switchList} aria-label={`What is on ${name}’s page`}>
        {parts.map((row) => (
          <li
            key={`${row.part} ${row.videoId ?? ''}`}
            className={pages.part}
            data-page-part={row.part}
          >
            <div className={pages.what}>
              <span className={pages.label}>
                <bdi className="t-body">{row.label}</bdi>
                {row.down ? (
                  <StatusChip tone="warning" label="Taken down" icon={CircleSlash} />
                ) : null}
              </span>
              {row.published ? (
                <span className={`t-body-sm ${styles.muted}`}>
                  Published <span data-when="">{row.published}</span>
                </span>
              ) : null}
              {row.down ? (
                <span className={`t-body-sm ${styles.muted}`}>
                  <span data-when="">{row.down.since}</span>: {row.down.why}
                </span>
              ) : null}
            </div>
            <Button
              size="sm"
              aria-label={`${row.down ? 'Put back' : 'Take down'}: ${row.label}`}
              onClick={() => setDoing(row)}
            >
              {row.down ? 'Put back' : 'Take down'}
            </Button>
          </li>
        ))}
      </ul>
      {doing && question ? (
        <ReasonDialog
          open
          onOpenChange={(open) => {
            if (!open) setDoing(null);
          }}
          title={question.title}
          restatement={question.what}
          confirmLabel={doing.down ? 'Put back' : 'Take down'}
          destructive={!doing.down}
          {...(doing.down
            ? {}
            : {
                help: 'The creator reads this on their dashboard. It also goes in the audit log, with your name.',
              })}
          onConfirm={async (reason) => {
            const { part, videoId, down } = doing;
            const problem = await consolePost(
              `/console/api/creator-pages/${down ? 'put-back' : 'take-down'}`,
              { handle, part, videoId, reason },
            );
            if (!problem) router.refresh();
            return problem;
          }}
        />
      ) : null}
    </>
  );
}

/** Something that is off a creator's page now, as the page loads it. */
export interface TakedownRow {
  id: string;
  handle: string;
  address: string;
  what: string;
  why: string;
  since: string;
  by: string;
}

/** Everything that is off creators' pages now, the latest first. Each opens the page it is on. */
export function TakedownTable({ rows }: { rows: readonly TakedownRow[] }) {
  const columns: readonly Column<TakedownRow>[] = [
    {
      key: 'page',
      header: 'Page',
      render: (row) => (
        <Link
          href={`/console/creators/pages?${new URLSearchParams({ page: row.handle })}`}
          className="sp-tap"
        >
          {row.address}
        </Link>
      ),
    },
    { key: 'what', header: 'What', render: (row) => row.what },
    { key: 'why', header: 'Why', render: (row) => <span className={pages.why}>{row.why}</span> },
    { key: 'since', header: 'Since', when: true, render: (row) => row.since },
    { key: 'by', header: 'By', render: (row) => row.by },
  ];
  return (
    <DataTable
      label="Taken down"
      columns={columns}
      rows={rows}
      rowId={(row) => row.id}
      empty={{
        title: 'Nothing is taken down.',
        body: 'What a founder takes off a creator’s page is listed here until it is put back.',
      }}
    />
  );
}
