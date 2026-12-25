'use client';

import { Button, focusFirstInvalid, SelectField, TextArea, TextField } from '@sp/ui/components';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, type FormEvent } from 'react';

import type { NewsProblem, ShownNews } from '../lib/account-news';
import { consolePost, consoleRequest, LOST_QUESTION, type RouteError } from './console-request';
import shared from './console.module.css';
import letters from './queue.module.css';
import { ReasonDialog } from './reason-dialog';

/** One thing that a founder fills in. */
export interface NewsField {
  name: string;
  label: string;
  help?: string;
  as: 'text' | 'words' | 'day' | 'choice';
  options?: readonly { value: string; label: string }[];
  /** The longest that it gets. */
  max?: number;
  /** What to say while it is empty; null for one that may be. */
  missing: string | null;
}

interface Refusal extends RouteError {
  problems?: readonly NewsProblem[];
}

/**
 * Announces something to everybody it concerns: the founder fills it in, reads the email as each of them gets
 * it, and only that dialog's button sends it. Nothing takes it back.
 */
export function NewsForm({
  path,
  fields,
  title,
}: {
  /** Of its routes: `<path>/check` and `<path>/announce`. */
  path: string;
  fields: readonly NewsField[];
  /** Of the dialog: "Announce the new Privacy Policy?" */
  title: string;
}) {
  const router = useRouter();
  const form = useRef<HTMLFormElement>(null);
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});
  const [busy, setBusy] = useState(false);
  /** The email as the server showed it, for what it was made of. */
  const [shown, setShown] = useState<
    (ShownNews & { typed: Readonly<Record<string, string>> }) | null
  >(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (form.current && Object.keys(errors).length > 0) focusFirstInvalid(form.current);
  }, [errors]);

  const look = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const data = new FormData(event.currentTarget);
    const typed = Object.fromEntries(
      fields.map(({ name }) => [name, String(data.get(name) ?? '').trim()]),
    );
    const missing = Object.fromEntries(
      fields.flatMap(({ name, missing: says }) => (says && !typed[name] ? [[name, says]] : [])),
    );
    if (Object.keys(missing).length > 0) return setErrors(missing);
    setBusy(true);
    setErrors({});
    const answer = await consoleRequest<ShownNews, Refusal>(`${path}/check`, typed, LOST_QUESTION);
    setBusy(false);
    if (answer.ok) {
      setShown({ typed, ...answer.value });
      setOpen(true);
      return;
    }
    const found: Record<string, string> = {};
    for (const { field, says } of answer.error?.problems ?? []) {
      found[field] = found[field] ? `${found[field]}. ${says}` : says;
    }
    setErrors(Object.keys(found).length > 0 ? found : { form: answer.message });
  };

  const announce = async (reason: string) => {
    if (!shown) return undefined;
    const problem = await consolePost(`${path}/announce`, {
      ...{ ...shown.typed, seen: shown.seen, reason },
    });
    if (!problem) {
      form.current?.reset();
      router.refresh();
    }
    return problem;
  };

  return (
    <>
      <form ref={form} className={shared.form} onSubmit={(event) => void look(event)} noValidate>
        {fields.map(({ name, label, help, as, options = [], max }) => {
          const common = {
            ...{ label, name },
            ...(help ? { help } : {}),
            ...(errors[name] ? { error: errors[name] } : {}),
          };
          if (as === 'choice') {
            const choices = [{ value: '', label: 'Pick one' }, ...options];
            return <SelectField key={name} {...common} options={choices} />;
          }
          if (as === 'words') {
            return (
              <TextArea key={name} {...common} rows={5} {...(max ? { maxLength: max } : {})} />
            );
          }
          const type = as === 'day' ? { type: 'date' } : {};
          return (
            <TextField
              key={name}
              {...common}
              {...type}
              autoComplete="off"
              {...(max ? { maxLength: max } : {})}
            />
          );
        })}
        {errors['form'] ? (
          <p className={`t-body-sm ${shared.error}`} role="alert">
            {errors['form']}
          </p>
        ) : null}
        <div>
          <Button type="submit" variant="primary" loading={busy}>
            Look at the email
          </Button>
        </div>
      </form>
      {shown ? (
        <ReasonDialog
          open={open}
          onOpenChange={setOpen}
          title={title}
          restatement={`${
            shown.people === 1 ? '1 person gets' : `${shown.people} people get`
          } this by email, from the next minute on. Creators see it on their dashboard too. It can’t be changed or taken back after that.`}
          confirmLabel="Announce"
          toRead
          onConfirm={announce}
        >
          <div className={letters.letter}>
            <p className="t-label">
              <bdi>{shown.subject}</bdi>
            </p>
            <div
              className={`t-body ${letters.outgoing}`}
              role="region"
              aria-label="The email"
              tabIndex={0}
              dir="auto"
            >
              {shown.body}
            </div>
          </div>
          {shown.doubts.length > 0 ? (
            <div className={letters.doubts}>
              <p className="t-body">Look at these again before you announce it:</p>
              <ul className="t-body-sm">
                {shown.doubts.map((doubt) => (
                  <li key={doubt}>
                    <bdi>{doubt}</bdi>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </ReasonDialog>
      ) : null}
    </>
  );
}

/** Says that the version on the site is a small fix, of which nobody has to hear (policy 25.2). */
export function SmallFix({ version }: { version: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  return (
    <>
      <div>
        <Button onClick={() => setOpen(true)}>It’s only a small fix</Button>
      </div>
      <ReasonDialog
        open={open}
        onOpenChange={setOpen}
        title="Nobody has to hear about it?"
        restatement={`Version ${version} then starts without an email to anybody. That is right only for something like a clearer sentence: a new use of people’s data, or a new company that gets it, matters to them (Privacy Policy 25.2).`}
        confirmLabel="It’s a small fix"
        help="What was changed. It goes in the audit log, with your name."
        onConfirm={async (reason) => {
          const problem = await consolePost('/console/api/terms/privacy/small-fix', { reason });
          if (!problem) router.refresh();
          return problem;
        }}
      />
    </>
  );
}
