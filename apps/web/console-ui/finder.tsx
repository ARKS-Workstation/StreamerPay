'use client';

import { Button, TextField } from '@sp/ui/components';
import { Fragment, useRef, useState, type FormEvent, type ReactNode } from 'react';

import { consoleRequest, LOST_QUESTION } from './console-request';
import styles from './console.module.css';

/**
 * Finds something by what a founder types. What it finds takes the place of `children`, until the
 * founder puts them back.
 */
export function Finder<Answer extends object>({
  label,
  help,
  path,
  says,
  results,
  back,
  children = null,
}: {
  label: string;
  help: string;
  /** Where to ask: it takes a POST of `{ find }`, so that no address stands in a link. */
  path: string;
  /** What was found, in a sentence. */
  says: (typed: string, answer: Answer) => string;
  /** What was found, under that. */
  results: (answer: Answer) => ReactNode;
  /** The button that puts `children` back. */
  back: string;
  children?: ReactNode;
}) {
  const form = useRef<HTMLFormElement>(null);
  const [found, setFound] = useState<{ typed: string; answer: Answer; search: number } | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const clear = () => {
    form.current?.reset();
    form.current?.querySelector('input')?.focus();
    setFound(null);
    setError(null);
  };
  const find = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const typed = String(new FormData(event.currentTarget).get('find') ?? '').trim();
    if (!typed) {
      clear();
      return;
    }
    setBusy(true);
    const answer = await consoleRequest<Answer>(path, { find: typed }, LOST_QUESTION);
    setBusy(false);
    setError(answer.ok ? null : answer.message);
    if (answer.ok) {
      setFound((last) => ({ typed, answer: answer.value, search: (last?.search ?? 0) + 1 }));
    }
  };

  return (
    <>
      <form
        method="post"
        ref={form}
        onSubmit={(event) => void find(event)}
        role="search"
        noValidate
      >
        <TextField
          label={label}
          name="find"
          help={help}
          autoComplete="off"
          maxLength={200}
          shortcut="/"
          action={
            <Button type="submit" loading={busy}>
              Find
            </Button>
          }
          {...(error ? { error } : {})}
        />
      </form>
      <p role="status" className={found ? `t-body-sm ${styles.found}` : 'sp-visually-hidden'}>
        {found ? says(found.typed, found.answer) : ''}
      </p>
      {found ? (
        <>
          {/* Each search starts anew: nothing done with the last one's results stays. */}
          <Fragment key={found.search}>{results(found.answer)}</Fragment>
          <div>
            <Button size="sm" onClick={clear}>
              {back}
            </Button>
          </div>
        </>
      ) : (
        children
      )}
    </>
  );
}
