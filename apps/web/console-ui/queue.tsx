'use client';

import { Button, EmptyState, SelectField, StatusChip, useShortcutKey } from '@sp/ui/components';
import { CircleCheck, Inbox, TriangleAlert } from 'lucide-react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import {
  createContext,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';

import type { DecisionView, LetterView, QueueRow } from '../lib/queue';
import { consoleRequest, LOST_QUESTION } from './console-request';
import {
  hasChanged,
  LetterDialog,
  LetterFields,
  showLetter,
  type LetterErrors,
  type ShownLetter,
  type TypedLetter,
} from './letter';
import styles from './queue.module.css';
import { ReasonDialog } from './reason-dialog';

/**
 * The founder queue's interactive parts (design 7.2 Queue split view): its list, the open item's
 * heading, the email a decision of it sends, and the footer with its decisions. Every item has a
 * page of its own, so the list and the item are always read afresh. What has to outlive a page is
 * kept in the frame around them: what was just decided, where the list was scrolled to, that the
 * next item takes the focus, and an email that a founder left half written.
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

/** What a founder typed into the email of an item, by the item's ID: only what they changed. */
type Letters = Readonly<Record<string, Partial<TypedLetter>>>;

/** In a context of its own, since it changes with every key. */
const LettersContext = createContext<{
  letters: Letters;
  /** Keeps what was typed for an item; null forgets it. */
  keep: (id: string, typed: Partial<TypedLetter> | null) => void;
} | null>(null);

/** Goes around every page of the queue. */
export function QueueFrame({ children }: { children: ReactNode }) {
  const openingRef = useRef(false);
  const listScrollRef = useRef(0);
  const [letters, setLetters] = useState<Letters>({});
  const [notice, notify] = useState<{ id: string; text: string } | null>(null);
  const kept = useMemo(
    () => ({
      letters,
      keep: (id: string, typed: Partial<TypedLetter> | null) =>
        setLetters(({ [id]: _, ...rest }) => (typed ? { ...rest, [id]: typed } : rest)),
    }),
    [letters],
  );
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
      <LettersContext value={kept}>{children}</LettersContext>
    </FrameContext>
  );
}

function useLetters() {
  const kept = useContext(LettersContext);
  if (!kept) throw new Error('the queue needs its frame');
  return kept;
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
              data-list-row=""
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

/** Back to the list, whose place an open item takes on a small screen. Esc does it too (8.2). */
export function BackToList() {
  return (
    <Link href="/console/queue" className="sp-tap" aria-keyshortcuts={useShortcutKey('Escape')}>
      All items
    </Link>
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

type Answer = { ok: true } | { ok: false; changed: boolean; message: string };

async function decide(id: string, body: unknown): Promise<Answer> {
  // Pressed twice, a decision is made once: the second is told that it has been.
  const answer = await consoleRequest(`/console/api/queue/${id}/decide`, body, LOST_QUESTION);
  return answer.ok
    ? { ok: true }
    : { ok: false, changed: hasChanged(answer.code), message: answer.message };
}

/**
 * The email that a decision sends, if one does, and the fixed footer (design 7.2) with one button
 * per decision the item offers. Each opens a dialog that says what happens and repeats the verb: it
 * asks why, or shows the email as it goes out. After a decision the next item opens; when someone
 * else decided first, or there is more to read by now, the dialog says so and the item then shows
 * that.
 */
export function QueueDecisions({
  id,
  title,
  decisions,
  letter,
  read,
  next,
}: {
  id: string;
  title: string;
  decisions: readonly DecisionView[];
  letter: LetterView | null;
  /** How far there was to read when the page was made (`QueueItemView.read`). */
  read: string | null;
  /** The item to open after this one. */
  next: string | null;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const { openingRef, notify } = useFrame();
  const { letters, keep } = useLetters();
  const formId = useId();
  const [deciding, setDeciding] = useState<DecisionView | null>(null);
  const [open, setOpen] = useState(false);
  const [answer, setAnswer] = useState('');
  const [answerMissing, setAnswerMissing] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const changedElsewhere = useRef(false);
  const primary = decisions.find((decision) => !decision.destructive)?.name;
  const chosen = deciding?.choice?.options.find((option) => option.value === answer);

  // A field nobody touched takes the draft when it comes.
  const edits = letters[id] ?? {};
  const [letterErrors, setLetterErrors] = useState<LetterErrors>({});
  const [letterError, setLetterError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [shown, setShown] = useState<ShownLetter | null>(null);
  const [showing, setShowing] = useState(false);
  const sendButton = useRef<HTMLButtonElement>(null);
  const typed: TypedLetter = {
    subject: edits.subject ?? letter?.subject ?? '',
    text: edits.text ?? letter?.text ?? '',
    signature: edits.signature ?? letter?.signature ?? '',
  };
  const sending = decisions.find((decision) => decision.name === letter?.decision);
  const type = (change: Partial<TypedLetter>) => {
    keep(id, { ...edits, ...change });
    setLetterErrors((errors) =>
      Object.fromEntries(Object.entries(errors).filter(([field]) => !(field in change))),
    );
    setLetterError(null);
  };
  const takeDraft = () => {
    const { text: _, ...rest } = edits;
    keep(id, rest);
    setLetterErrors({});
  };
  const check = async () => {
    if (!sending || checking) return;
    setChecking(true);
    setLetterErrors({});
    setLetterError(null);
    const answer = await showLetter(id, sending.name, typed, read);
    setChecking(false);
    if (answer.ok) {
      setShown(answer.letter);
      setShowing(true);
      return;
    }
    setLetterErrors(answer.errors);
    if (Object.keys(answer.errors).length === 0) setLetterError(answer.message);
    if (answer.changed) router.refresh();
  };

  /** Records a decision and opens the next item, or says why it was not taken. */
  const submit = async (decision: DecisionView, body: object): Promise<string | undefined> => {
    const result = await decide(id, { decision: decision.name, read, ...body });
    if (!result.ok) {
      changedElsewhere.current = result.changed;
      return result.message;
    }
    setLeaving(true);
    keep(id, null);
    notify({ id, text: decision.done });
    openingRef.current = true;
    const target = next ? `/console/queue/${next}` : '/console/queue';
    if (target !== pathname) router.push(target);
    router.refresh();
    return undefined;
  };
  // The item changed under this founder: show it as it is now.
  const closed = () => {
    if (changedElsewhere.current) router.refresh();
  };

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
    return submit(deciding, {
      ...(chosen ? { choice: chosen.value } : {}),
      ...(reason ? { reason } : {}),
    });
  };

  return (
    <>
      {letter && sending ? (
        <LetterFields
          formId={formId}
          letter={letter}
          typed={typed}
          errors={letterErrors}
          error={letterError}
          onType={type}
          onUseDraft={takeDraft}
          onSubmit={() => void check()}
        />
      ) : null}
      <div className={styles.footer} data-queue-footer="">
        {decisions.map((decision) => (
          <Button
            key={decision.name}
            variant={decision.name === primary ? 'primary' : 'secondary'}
            loading={leaving || (decision === sending && checking)}
            {...(decision === sending
              ? { ref: sendButton, type: 'submit' as const, form: formId }
              : { onClick: () => start(decision) })}
          >
            {decision.label}
          </Button>
        ))}
      </div>
      {sending && shown ? (
        <LetterDialog
          key={shown.seen}
          open={showing}
          onOpenChange={(open) => {
            setShowing(open);
            if (!open) closed();
          }}
          returnFocus={sendButton}
          decision={sending}
          letter={shown}
          onSend={async (sure) => {
            const { subject, text, signature } = typed;
            const letter = { subject, text, signature, seen: shown.seen, sure };
            const problem = await submit(sending, { letter });
            if (!problem) setShowing(false);
            return problem;
          }}
        />
      ) : null}
      {deciding ? (
        <ReasonDialog
          open={open}
          onOpenChange={(next) => {
            setOpen(next);
            if (!next) closed();
          }}
          title={`${deciding.label}: ${title}`}
          restatement={deciding.says}
          confirmLabel={deciding.label}
          destructive={deciding.destructive}
          reasonOptional={deciding.reason === 'optional'}
          {...(deciding.reasonGoesTo
            ? {
                help: 'The buyer reads this, word for word. It also goes in the audit log, with your name.',
              }
            : {})}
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
    </>
  );
}
