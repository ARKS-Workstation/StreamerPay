'use client';

import { ANSWER_MAX, ANSWER_SUBJECT_MAX } from '@sp/domain/answers';
import { Button, Checkbox, Dialog, TextArea, TextField } from '@sp/ui/components';
import { CircleAlert } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, type RefObject } from 'react';

import type { DecisionView, LetterView } from '../lib/queue';
import { consoleRequest, LOST_QUESTION, type RouteError } from './console-request';
import shared from './console.module.css';
import styles from './queue.module.css';

/**
 * The email that a founder writes to the person an item is about (plan 11.3, P22): its fields, with
 * a draft to start from when there is one, and the dialog that shows the email as it goes out. Only
 * that dialog's button sends it.
 */

export interface TypedLetter {
  subject: string;
  text: string;
  signature: string;
}

/** What the server found, said under the field it is about. */
export type LetterErrors = Partial<Record<keyof TypedLetter, string>>;

/** The email as it goes out, and what the founder has to say is right first. */
export interface ShownLetter extends TypedLetter {
  to: string;
  doubts: readonly string[];
  /** Stands for exactly this email when it is sent. */
  seen: string;
}

/** Why the server would not show it, with what is wrong in each field. */
interface LetterRefusal extends RouteError {
  problems?: readonly { field: keyof TypedLetter; says: string }[];
}

/** Whether a decision was refused because the item has changed since the page was opened. */
export const hasChanged = (code: string | null): boolean =>
  code === 'already_decided' || code === 'more_to_read';

/** Asks the server for the email as it would go out. Sends nothing. */
export async function showLetter(
  id: string,
  decision: string,
  typed: TypedLetter,
  /** How far the page had got (`QueueItemView.read`). */
  read: string | null,
): Promise<
  | { ok: true; letter: ShownLetter }
  | {
      ok: false;
      errors: LetterErrors;
      message: string;
      /** The item is not as the page shows it any more. */
      changed: boolean;
    }
> {
  const answer = await consoleRequest<ShownLetter, LetterRefusal>(
    `/console/api/queue/${id}/letter`,
    { decision, ...typed, read },
    LOST_QUESTION,
  );
  if (answer.ok) return { ok: true, letter: answer.value };
  const errors: LetterErrors = {};
  for (const { field, says } of answer.error?.problems ?? []) {
    errors[field] = errors[field] ? `${errors[field]}. ${says}` : says;
  }
  const { code, message } = answer;
  return { ok: false, errors, message, changed: hasChanged(code) };
}

/** Seconds between looks at whether the draft has come, and how often it is looked for. */
const DRAFT_POLL_SECONDS = 5;
const DRAFT_POLLS = 60;

/** Reads the page again while a draft is on its way, for five minutes. */
function useDraftPolling(waiting: boolean): void {
  const router = useRouter();
  useEffect(() => {
    if (!waiting) return;
    let polls = 0;
    const timer = setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      polls += 1;
      if (polls >= DRAFT_POLLS) clearInterval(timer);
      router.refresh();
    }, DRAFT_POLL_SECONDS * 1000);
    return () => clearInterval(timer);
  }, [waiting, router]);
}

/** The fields. Whatever a founder has typed stays when a draft arrives after it. */
export function LetterFields({
  formId,
  letter,
  typed,
  errors,
  error,
  onType,
  onUseDraft,
  onSubmit,
}: {
  formId: string;
  letter: LetterView;
  typed: TypedLetter;
  errors: LetterErrors;
  /** What went wrong that no field is to blame for. */
  error: string | null;
  onType: (change: Partial<TypedLetter>) => void;
  onUseDraft: () => void;
  onSubmit: () => void;
}) {
  const form = useRef<HTMLFormElement>(null);
  useDraftPolling(letter.waiting);
  // The first field that something is wrong with takes the focus (design 7.1).
  useEffect(() => {
    if (Object.keys(errors).length === 0) return;
    form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [errors]);
  return (
    <form
      ref={form}
      id={formId}
      className={styles.letter}
      aria-labelledby={`${formId}-title`}
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
    >
      <h3 id={`${formId}-title`} className="t-label">
        Your answer to <bdi>{letter.to}</bdi>
      </h3>
      {letter.notes.length > 0 ? (
        <div className={`t-body-sm ${styles.letterNotes}`} role="status">
          {letter.notes.map((note) => (
            <p key={note}>
              <bdi>{note}</bdi>
            </p>
          ))}
        </div>
      ) : null}
      <TextField
        label="Subject"
        value={typed.subject}
        maxLength={ANSWER_SUBJECT_MAX}
        autoComplete="off"
        onChange={(event) => onType({ subject: event.target.value })}
        {...(errors.subject ? { error: errors.subject } : {})}
      />
      <TextArea
        label="Answer"
        value={typed.text}
        maxLength={ANSWER_MAX}
        rows={10}
        help="Separate paragraphs with a blank line. A figure from our terms goes in as a slot, such as {{creator_share}}."
        onChange={(event) => onType({ text: event.target.value })}
        // The browser scrolls to the caret's line; the rest of the box would stay under the footer.
        onKeyUp={(event) => {
          if (event.key === 'Tab') event.currentTarget.scrollIntoView({ block: 'nearest' });
        }}
        {...(errors.text ? { error: errors.text } : {})}
      />
      {letter.text && typed.text !== letter.text ? (
        <div>
          <Button type="button" variant="secondary" size="sm" onClick={onUseDraft}>
            Use Claude’s draft
          </Button>
        </div>
      ) : null}
      <TextField
        label="Signed by"
        value={typed.signature}
        maxLength={40}
        autoComplete="given-name"
        help="Your first name, as they’ll see it."
        onChange={(event) => onType({ signature: event.target.value })}
        {...(errors.signature ? { error: errors.signature } : {})}
      />
      {error ? <LetterError>{error}</LetterError> : null}
    </form>
  );
}

function LetterError({ children }: { children: string }) {
  return (
    <p className={`t-body-sm ${shared.error}`} role="alert">
      <CircleAlert size={16} aria-hidden="true" />
      <span>{children}</span>
    </p>
  );
}

/** The email as it goes out. Its button is the only thing in the console that sends one. */
export function LetterDialog({
  open,
  onOpenChange,
  returnFocus,
  decision,
  letter,
  onSend,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The button that opened it. */
  returnFocus: RefObject<HTMLButtonElement | null>;
  decision: DecisionView;
  letter: ShownLetter;
  /** Sends it; returns what went wrong, or nothing. */
  onSend: (sure: boolean) => Promise<string | undefined>;
}) {
  const [sure, setSure] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const doubted = letter.doubts.length > 0;
  const close = (next: boolean) => {
    if (!busy) onOpenChange(next);
  };
  const send = async () => {
    setBusy(true);
    setError(null);
    const problem = await onSend(sure);
    setBusy(false);
    if (problem) setError(problem);
  };
  return (
    <Dialog
      open={open}
      onOpenChange={close}
      title={`${decision.label}?`}
      description={decision.says}
      returnFocus={returnFocus}
      toRead
      footer={
        <>
          <Button variant="secondary" onClick={() => close(false)}>
            Cancel
          </Button>
          <Button
            variant="primary"
            loading={busy}
            onClick={() => void send()}
            {...(doubted && !sure ? { disabledReason: 'Say that it’s right first.' } : {})}
          >
            {decision.label}
          </Button>
        </>
      }
    >
      <dl className={`t-body-sm ${styles.envelope}`}>
        <div>
          <dt>To</dt>
          <dd>
            <bdi>{letter.to}</bdi>
          </dd>
        </div>
        <div>
          <dt>Subject</dt>
          <dd>
            <bdi>{letter.subject}</bdi>
          </dd>
        </div>
      </dl>
      <div
        className={`t-body ${styles.outgoing}`}
        role="region"
        aria-label="The email"
        tabIndex={0}
        dir="auto"
      >
        {`${letter.text}\n\n${letter.signature}`}
      </div>
      <p className={`t-body-sm ${shared.muted}`}>
        Our name, our address and an unsubscribe link go under it.
      </p>
      {doubted ? (
        <div className={styles.doubts}>
          <p className="t-body">Look at these again. Our rules keep them out of a draft:</p>
          <ul className="t-body-sm">
            {letter.doubts.map((doubt) => (
              <li key={doubt}>
                <bdi>{doubt}</bdi>
              </li>
            ))}
          </ul>
          <Checkbox
            label={letter.doubts.length === 1 ? 'It’s right' : 'They’re all right'}
            checked={sure}
            onChange={(event) => setSure(event.target.checked)}
          />
        </div>
      ) : null}
      {error ? <LetterError>{error}</LetterError> : null}
    </Dialog>
  );
}
