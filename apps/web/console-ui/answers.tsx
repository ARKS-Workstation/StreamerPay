'use client';

import type { AnswerTopic } from '@sp/domain';
import {
  Button,
  Dialog,
  focusFirstInvalid,
  SelectField,
  TextArea,
  TextField,
} from '@sp/ui/components';
import { useRouter } from 'next/navigation';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  useTransition,
  type FormEvent,
  type ReactNode,
} from 'react';

import { TOPIC_LABEL } from '../chrome/answer-copy';
import styles from './answers.module.css';
import shared from './console.module.css';
import { consolePost, ReasonDialog } from './reason-dialog';

/**
 * The answer bank's controls (plan 11.3, P22): writing an answer, approving it in the wording the
 * founder reads, and taking it out of use. A reason is asked for and never required: a founder
 * reads through many of these in a row.
 */

interface Changed {
  /** Said to a screen reader; everyone else sees the entry change in its place. */
  text: string;
  /** Where the keyboard goes once the page shows the change: the first of these still on it. */
  focus: readonly string[];
}

const BankContext = createContext<(changed: Changed) => void>(() => undefined);

const headingId = (id: string) => `answer-${id}`;

/** Reads the page again after a change, says what changed, and keeps the keyboard's place. */
export function BankFrame({ children }: { children: ReactNode }) {
  const router = useRouter();
  const [said, setSaid] = useState('');
  const [reading, startReading] = useTransition();
  const target = useRef<readonly string[]>([]);
  const changed = useCallback(
    ({ text, focus }: Changed) => {
      setSaid(text);
      target.current = focus;
      startReading(() => router.refresh());
    },
    [router],
  );
  useEffect(() => {
    if (reading) return;
    for (const id of target.current) {
      const heading = document.getElementById(headingId(id));
      if (!heading) continue;
      heading.focus();
      break;
    }
    target.current = [];
  }, [reading]);
  return (
    <BankContext value={changed}>
      <p className="sp-visually-hidden" role="status">
        {said}
      </p>
      {children}
    </BankContext>
  );
}

/** An entry's question, which the keyboard comes back to after a change. */
export function AnswerHeading({ id, children }: { id: string; children: string }) {
  return (
    <h3 id={headingId(id)} className="t-label" tabIndex={-1}>
      {children}
    </h3>
  );
}

/** This entry, then its neighbours, for when it has left the list. */
function nearby(id: string): string[] {
  const ids = [...document.querySelectorAll<HTMLElement>('[data-answer]')].map(
    (entry) => entry.dataset.answer ?? '',
  );
  const at = ids.indexOf(id);
  return [id, ids[at + 1], ids[at - 1]].filter((one) => one !== undefined);
}

interface Wording {
  topic: AnswerTopic;
  question: string;
  answer: string;
}

const TOPICS = Object.entries(TOPIC_LABEL).map(([value, label]) => ({ value, label }));

/** Writes a new answer, a draft's wording (`id`), or new wording for one in use (`replaces`). */
export function AnswerEditor({
  target,
  wording,
  trigger,
  title,
}: {
  target: { id?: string; replaces?: string };
  wording?: Wording;
  trigger: ReactNode;
  title: string;
}) {
  const changed = useContext(BankContext);
  const form = useRef<HTMLFormElement>(null);
  const [open, setOpen] = useState(false);
  const [errors, setErrors] = useState<{ question?: string; answer?: string; form?: string }>({});
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (form.current) focusFirstInvalid(form.current);
  }, [errors]);

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const value = (key: string) => String(data.get(key) ?? '').trim();
    const missing = {
      ...(value('question') ? {} : { question: 'Write the question.' }),
      ...(value('answer') ? {} : { answer: 'Write the answer.' }),
    };
    if (Object.keys(missing).length > 0) return setErrors(missing);
    setBusy(true);
    setErrors({});
    const reason = value('reason').replace(/\s+/g, ' ');
    const result = await saveAnswer({
      ...target,
      topic: value('topic'),
      question: value('question'),
      answer: value('answer'),
      ...(reason ? { reason } : {}),
    });
    setBusy(false);
    if (!result.ok) return setErrors({ form: result.error });
    setOpen(false);
    changed({ text: 'Draft saved.', focus: [result.id] });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (busy) return;
        setOpen(next);
        setErrors({});
      }}
      title={title}
      description="Say only what our terms say, and write each figure as a slot, such as {{creator_share}}. It’s a draft until a founder approves it."
      trigger={trigger}
    >
      <form ref={form} className={shared.form} onSubmit={save} noValidate>
        <SelectField
          label="Topic"
          name="topic"
          options={TOPICS}
          defaultValue={wording?.topic ?? TOPICS[0]?.value}
        />
        <TextField
          label="Question"
          name="question"
          help="As someone would ask it."
          defaultValue={wording?.question}
          maxLength={200}
          autoComplete="off"
          {...(errors.question ? { error: errors.question } : {})}
        />
        <TextArea
          label="Answer"
          name="answer"
          help="Separate paragraphs with a blank line."
          defaultValue={wording?.answer}
          rows={10}
          maxLength={2000}
          {...(errors.answer ? { error: errors.answer } : {})}
        />
        <TextField
          label="Reason (optional)"
          name="reason"
          help="Goes in the audit log, with your name."
          maxLength={500}
          autoComplete="off"
          {...(errors.form ? { error: errors.form } : {})}
        />
        <div className={styles.actions}>
          <Button type="submit" variant="primary" loading={busy}>
            Save draft
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

async function saveAnswer(
  body: object,
): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  const failed = { ok: false as const, error: 'That didn’t work. Try again.' };
  try {
    const response = await fetch('/console/api/answers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      credentials: 'same-origin',
    });
    const json = (await response.json().catch(() => null)) as {
      id?: string;
      error?: { message?: string };
    } | null;
    if (response.ok && json?.id) return { ok: true, id: json.id };
    return json?.error?.message ? { ok: false, error: json.error.message } : failed;
  } catch {
    return { ok: false, error: 'Can’t reach StreamerPay. Try again.' };
  }
}

/** What a founder can do with an entry that is not out of use. */
export function AnswerActions({
  id,
  status,
  wording,
  replaces,
  reworded,
  approveBlockedBy,
}: {
  id: string;
  status: 'draft' | 'approved';
  wording: Wording;
  /** It takes the place of an answer in use. */
  replaces: boolean;
  /** Its new wording is in the list already. */
  reworded: boolean;
  /** Why it cannot be approved, if it cannot. */
  approveBlockedBy: string | null;
}) {
  const changed = useContext(BankContext);
  const [asking, setAsking] = useState<'approve' | 'retire' | null>(null);
  const draft = status === 'draft';
  const { question, answer } = wording;
  const named = (verb: string) => ({ 'aria-label': `${verb}: ${question}` });
  const post = async (action: 'approve' | 'retire', reason: string, text: string) => {
    const focus = nearby(id);
    const problem = await consolePost(`/console/api/answers/${id}/${action}`, {
      ...(action === 'approve' ? { question, answer } : {}),
      ...(reason ? { reason } : {}),
    });
    if (!problem) changed({ text, focus });
    return problem;
  };
  const dialog = (action: 'approve' | 'retire') => ({
    open: asking === action,
    onOpenChange: (open: boolean) => setAsking(open ? action : null),
    reasonOptional: true,
  });
  return (
    <div className={styles.actions}>
      {draft ? (
        <Button
          variant="secondary"
          size="sm"
          onClick={() => setAsking('approve')}
          {...named('Approve')}
          {...(approveBlockedBy ? { disabledReason: approveBlockedBy } : {})}
        >
          Approve
        </Button>
      ) : null}
      {draft || !reworded ? (
        <AnswerEditor
          target={draft ? { id } : { replaces: id }}
          wording={wording}
          title={draft ? 'Edit this draft' : 'New wording'}
          trigger={
            <Button variant="secondary" size="sm" {...named(draft ? 'Edit' : 'Reword')}>
              {draft ? 'Edit' : 'Reword'}
            </Button>
          }
        />
      ) : null}
      <Button
        variant="secondary"
        size="sm"
        onClick={() => setAsking('retire')}
        {...named(draft ? 'Discard' : 'Retire')}
      >
        {draft ? 'Discard' : 'Retire'}
      </Button>
      <ReasonDialog
        {...dialog('approve')}
        title="Approve this answer?"
        restatement={`“${question}” Claude drafts from it from now on${
          replaces ? ', and no longer from the wording it replaces' : ''
        }. A founder still sends every answer.`}
        confirmLabel="Approve"
        onConfirm={(reason) => post('approve', reason, 'Approved.')}
      />
      <ReasonDialog
        {...dialog('retire')}
        title={draft ? 'Discard this draft?' : 'Retire this answer?'}
        restatement={
          draft
            ? `“${question}” It’s never used. It stays in the list of retired ones.`
            : `“${question}” Claude no longer drafts from it. Drafts that are written already stay.`
        }
        confirmLabel={draft ? 'Discard' : 'Retire'}
        destructive
        onConfirm={(reason) => post('retire', reason, draft ? 'Discarded.' : 'Retired.')}
      />
    </div>
  );
}
