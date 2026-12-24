'use client';

import { Button, EmptyState, SelectField, StatusChip } from '@sp/ui/components';
import { CircleCheck, Inbox, TriangleAlert } from 'lucide-react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';

import type { DecisionView, QueueRow } from '../lib/queue';
import styles from './queue.module.css';
import { ReasonDialog } from './reason-dialog';

/**
 * The founder queue's interactive parts (design 7.2 Queue split view): its list, the open item's
 * heading, and the footer with that item's decisions. Every item has a page of its own, so the list
 * and the item are always read afresh. What has to outlive a page is kept in the frame around them:
 * what was just decided, where the list was scrolled to, and that the next item takes the focus.
 */
interface Frame {
  /** An item is opening from inside the queue: what shows next takes the focus. */
  openingRef: { current: boolean };
  listScrollRef: { current: number };
  /** Says what was decided; null clears it. */
  notify: (notice: { id: string; text: string } | null) => void;
}

const FrameContext = createContext<Frame | null>(null);

function useFrame(): Frame {
  const frame = useContext(FrameContext);
  if (!frame) throw new Error('the queue needs its frame');
  return frame;
}

/** Goes around every page of the queue. */
export function QueueFrame({ children }: { children: ReactNode }) {
  const openingRef = useRef(false);
  const listScrollRef = useRef(0);
  const [notice, notify] = useState<{ id: string; text: string } | null>(null);
  return (
    <FrameContext value={useMemo(() => ({ openingRef, listScrollRef, notify }), [])}>
      <div role="status" className={styles.status}>
        {notice ? (
          <p className="t-body">
            <CircleCheck size={16} aria-hidden="true" />
            {notice.text}. <Link href={`/console/queue/${notice.id}`}>See that item</Link>
          </p>
        ) : null}
      </div>
      {children}
    </FrameContext>
  );
}

/** Gives `ref` the focus when what it holds was opened from inside the queue. */
function useOpened(ref: { current: HTMLElement | null }): void {
  const { openingRef } = useFrame();
  useEffect(() => {
    if (!openingRef.current) return;
    openingRef.current = false;
    ref.current?.focus();
  }, [openingRef, ref]);
}

/** The items, urgent ones first, then by deadline. */
export function QueueList({
  rows,
  picked,
  shown,
  label,
}: {
  rows: readonly QueueRow[];
  /** The item whose page this is. */
  picked: string | null;
  /** The item a wide screen shows beside the list, picked or not. */
  shown: string | null;
  label: string;
}) {
  const { openingRef, listScrollRef, notify } = useFrame();
  const list = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (!list.current) return;
    list.current.scrollTop = listScrollRef.current;
    // The open item stays in view, without moving the page.
    const row = list.current.querySelector<HTMLElement>('[aria-current]');
    if (!row) return;
    const box = list.current.getBoundingClientRect();
    const { top, bottom } = row.getBoundingClientRect();
    if (top < box.top) list.current.scrollTop -= box.top - top;
    else if (bottom > box.bottom) list.current.scrollTop += bottom - box.bottom;
  }, [listScrollRef]);
  return (
    <nav
      ref={list}
      className={styles.list}
      aria-label={label}
      onScroll={(event) => {
        listScrollRef.current = event.currentTarget.scrollTop;
      }}
    >
      <ul>
        {rows.map((row) => (
          <li key={row.id}>
            <Link
              href={`/console/queue/${row.id}`}
              className={styles.row}
              aria-current={row.id === picked ? 'page' : undefined}
              data-shown={row.id === shown || undefined}
              // What strangers wrote is loaded when a founder opens it, not before.
              prefetch={false}
              onClick={() => {
                openingRef.current = true;
                notify(null);
              }}
            >
              <span className={`t-body-sm ${styles.rowKind}`}>
                {row.kind}
                {row.urgent ? (
                  <StatusChip tone="danger" label="Urgent" icon={TriangleAlert} />
                ) : null}
              </span>
              <span className={`t-label ${styles.rowTitle}`} dir="auto">
                {row.title}
              </span>
              <span className={`t-body-sm ${styles.rowNote}`}>
                {row.at ? `${row.note} on ${row.at}` : row.note}
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}

/** The open item's title. */
export function QueueHeading({ children }: { children: ReactNode }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useOpened(heading);
  return (
    <h2 ref={heading} className={`t-h3 ${styles.title}`} tabIndex={-1} dir="auto">
      {children}
    </h2>
  );
}

/** What stands where the list was, once the last item is decided (design 9.3). */
export function QueueEmpty() {
  const box = useRef<HTMLDivElement>(null);
  useOpened(box);
  return (
    <div ref={box} className={styles.empty} tabIndex={-1}>
      <EmptyState icon={Inbox} title="Queue's clear.">
        Go play something.
      </EmptyState>
    </div>
  );
}

type Answer = { ok: true } | { ok: false; decided: boolean; message: string };

async function decide(id: string, body: unknown): Promise<Answer> {
  try {
    const response = await fetch(`/console/api/queue/${id}/decide`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      credentials: 'same-origin',
    });
    if (response.ok) return { ok: true };
    const json = (await response.json().catch(() => null)) as {
      error?: { code?: string; message?: string };
    } | null;
    return {
      ok: false,
      decided: json?.error?.code === 'already_decided',
      message: json?.error?.message ?? 'That didn’t work. Try again.',
    };
  } catch {
    return { ok: false, decided: false, message: 'Can’t reach StreamerPay. Try again.' };
  }
}

/**
 * The fixed footer (design 7.2): one button per decision the item offers. Each opens a dialog that
 * says what happens, asks why, and repeats the verb. After a decision the next item opens; when
 * someone else decided first, the dialog says so and the item then shows their decision.
 */
export function QueueFooter({
  id,
  title,
  decisions,
  next,
}: {
  id: string;
  title: string;
  decisions: readonly DecisionView[];
  /** The item to open after this one. */
  next: string | null;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const { openingRef, notify } = useFrame();
  const [deciding, setDeciding] = useState<DecisionView | null>(null);
  const [open, setOpen] = useState(false);
  const [answer, setAnswer] = useState('');
  const [answerMissing, setAnswerMissing] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const decidedElsewhere = useRef(false);
  const primary = decisions.find((decision) => !decision.destructive)?.name;
  const chosen = deciding?.choice?.options.find((option) => option.value === answer);

  const start = (decision: DecisionView) => {
    setAnswer(decision.choice?.initial ?? '');
    setAnswerMissing(false);
    setDeciding(decision);
    setOpen(true);
  };
  const confirm = async (reason: string) => {
    if (!deciding) return undefined;
    if (deciding.choice && !chosen) {
      setAnswerMissing(true);
      return false;
    }
    const result = await decide(id, {
      decision: deciding.name,
      ...(chosen ? { choice: chosen.value } : {}),
      ...(reason ? { reason } : {}),
    });
    if (!result.ok) {
      decidedElsewhere.current = result.decided;
      return result.message;
    }
    setLeaving(true);
    notify({ id, text: deciding.done });
    openingRef.current = true;
    const target = next ? `/console/queue/${next}` : '/console/queue';
    if (target !== pathname) router.push(target);
    router.refresh();
    return undefined;
  };

  return (
    <div className={styles.footer} data-queue-footer="">
      {decisions.map((decision) => (
        <Button
          key={decision.name}
          variant={decision.name === primary ? 'primary' : 'secondary'}
          loading={leaving}
          onClick={() => start(decision)}
        >
          {decision.label}
        </Button>
      ))}
      {deciding ? (
        <ReasonDialog
          open={open}
          onOpenChange={(next) => {
            setOpen(next);
            // The item changed under this founder: show it as it is now.
            if (!next && decidedElsewhere.current) router.refresh();
          }}
          title={`${deciding.label}: ${title}`}
          restatement={deciding.says}
          confirmLabel={deciding.label}
          destructive={deciding.destructive}
          reasonOptional={deciding.reason === 'optional'}
          onConfirm={confirm}
        >
          {deciding.choice ? (
            <SelectField
              label={deciding.choice.label}
              options={
                deciding.choice.initial === null
                  ? [{ value: '', label: 'Pick one' }, ...deciding.choice.options]
                  : deciding.choice.options
              }
              value={answer}
              onChange={(event) => {
                setAnswer(event.target.value);
                setAnswerMissing(false);
              }}
              {...(answerMissing ? { error: 'Pick one first.' } : {})}
              {...(chosen ? { help: chosen.says } : {})}
            />
          ) : null}
        </ReasonDialog>
      ) : null}
    </div>
  );
}
