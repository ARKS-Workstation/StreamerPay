'use client';

import { letterText } from '@sp/domain/answers';
import { Button, TextArea } from '@sp/ui/components';
import { useRouter } from 'next/navigation';
import { useRef, useState, type FormEvent } from 'react';

import { WORDS_MAX } from '../chrome/notice-words';
import { consolePost } from './console-request';
import styles from './console.module.css';
import own from './creators.module.css';
import { FormDialog } from './form-dialog';
import { LongText } from './long-text';
import history from './person-history.module.css';
import { Said } from './said';

/** A founder's note about a creator, formatted on the server. */
export interface NoteRow {
  id: string;
  body: string;
  by: string;
  at: string;
}

/** What the founders wrote down about a creator, the newest first (plan 14.2): only they read it. */
export function CreatorNotes({
  creatorId,
  notes,
}: {
  creatorId: string;
  notes: readonly NoteRow[];
}) {
  const router = useRouter();
  const form = useRef<HTMLFormElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [leaving, setLeaving] = useState<NoteRow | null>(null);
  const path = `/console/api/creators/${creatorId}`;

  const add = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const body = letterText(String(new FormData(event.currentTarget).get('note') ?? ''));
    setStatus('');
    if (!body) {
      setError('Write the note first.');
      form.current?.querySelector('textarea')?.focus();
      return;
    }
    setBusy(true);
    setError(null);
    const problem = await consolePost(`${path}/add-note`, { body });
    setBusy(false);
    if (problem) {
      setError(problem);
      return;
    }
    form.current?.reset();
    setStatus('The note is added.');
    router.refresh();
  };

  return (
    <>
      <form ref={form} className={styles.form} onSubmit={(event) => void add(event)} noValidate>
        <TextArea
          label="New note"
          name="note"
          rows={3}
          maxLength={WORDS_MAX}
          help="Only founders read notes. Write what the next one of us needs to know, and nothing about buyers."
          {...(error ? { error } : {})}
        />
        <div>
          <Button type="submit" loading={busy}>
            Add note
          </Button>
        </div>
      </form>
      <Said text={status} after={notes} />
      {notes.length > 0 ? (
        <ul className={history.list} aria-label="Notes">
          {notes.map((note) => (
            <li key={note.id} className={history.entry} data-note="">
              <LongText label={`Note of ${note.at}`} className={own.written ?? ''} role="group">
                {note.body}
              </LongText>
              <div className={own.under}>
                <p className={`t-body-sm ${history.meta}`}>
                  <span data-when="">{note.at}</span>, <bdi>{note.by}</bdi>
                </p>
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={`Delete the note of ${note.at}`}
                  onClick={() => {
                    setStatus('');
                    setLeaving(note);
                  }}
                >
                  Delete
                </Button>
              </div>
            </li>
          ))}
        </ul>
      ) : null}
      {leaving ? (
        <FormDialog
          title="Delete this note?"
          description="It is gone for good. The audit log keeps that you deleted it, and not what it said."
          submitLabel="Delete note"
          destructive
          fields={[]}
          read={() => ({ path: `${path}/delete-note`, body: { noteId: leaving.id } })}
          about={{}}
          reason={null}
          onClose={() => setLeaving(null)}
          onDone={() => setStatus('The note is deleted.')}
        />
      ) : null}
    </>
  );
}
