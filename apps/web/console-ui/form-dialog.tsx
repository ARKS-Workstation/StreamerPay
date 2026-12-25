'use client';

import { Button, Dialog, TextField } from '@sp/ui/components';
import { useRouter } from 'next/navigation';
import { useRef, useState, type FormEvent, type ReactNode } from 'react';

import { consoleRequest, type ConsoleAnswer } from './console-request';
import styles from './console.module.css';
import forms from './form-dialog.module.css';

const WHY = 'Say why, for the audit log.';

/**
 * A console change that needs more than a reason: its fields, and why, in one dialog. Each problem
 * shows on its own field, and focus moves to the first.
 */
export function FormDialog<Field extends string>({
  title,
  description,
  submitLabel,
  destructive = false,
  fields,
  read,
  about,
  reason = 'Goes in the audit log, with your name.',
  preview,
  send = consoleRequest,
  seesAnew,
  onClose,
  onDone,
  children,
}: {
  title: string;
  description: ReactNode;
  submitLabel: string;
  destructive?: boolean;
  /** The names of the fields above the reason, in their order. */
  fields: readonly Field[];
  /** What to post, and where to; or what is wrong with the fields. */
  read: (
    data: FormData,
  ) => { path: string; body: Record<string, unknown> } | { errors: Partial<Record<Field, string>> };
  /** Which field a server's error is about. */
  about: Readonly<Record<string, Field>>;
  /** Who reads the reason, or what to say in it; null for a change that does not ask for one. */
  reason?: string | null;
  /** What it will look like, under the fields. */
  preview?: ReactNode;
  /** How it is posted: `confirmedRequest` for a change that takes the founder's passkey. */
  send?: (path: string, body: Record<string, unknown>) => Promise<ConsoleAnswer<unknown>>;
  /**
   * The refusal after which the dialog goes on with what the page says then, such as new figures to
   * approve. After any other the page is read again once the dialog is closed, so that it is not taken
   * away with its message.
   */
  seesAnew?: string;
  onClose: () => void;
  /** The change is made, with what the server answered; the page is read again meanwhile. */
  onDone?: (answer: unknown) => void;
  children?: (errors: Partial<Record<Field, { error: string }>>) => ReactNode;
}) {
  const router = useRouter();
  const form = useRef<HTMLFormElement>(null);
  const [errors, setErrors] = useState<Partial<Record<Field | 'reason' | 'form', string>>>({});
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState(false);
  /** A change that is on its way cannot be called back, so the dialog stays until it has come through. */
  const close = () => {
    if (busy) return;
    onClose();
    if (refused) router.refresh();
  };

  const show = (found: typeof errors) => {
    setErrors(found);
    const first = [...fields, 'reason' as const].find((field) => found[field]);
    if (!first) return;
    requestAnimationFrame(() =>
      form.current?.querySelector<HTMLElement>(`[name="${first}"]`)?.focus(),
    );
  };
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const data = new FormData(event.currentTarget);
    const change = read(data);
    // One line: the audit log takes no line breaks.
    const why = String(data.get('reason') ?? '')
      .trim()
      .replace(/\s+/g, ' ');
    const missing = reason !== null && !why;
    if ('errors' in change || missing) {
      return show({
        ...('errors' in change ? change.errors : {}),
        ...(missing ? { reason: WHY } : {}),
      } as typeof errors);
    }
    setBusy(true);
    setErrors({});
    const body = reason === null ? change.body : { ...change.body, reason: why };
    const answer = await send(change.path, body);
    setBusy(false);
    if (!answer.ok) {
      if (answer.code === seesAnew) router.refresh();
      else setRefused(true);
      return show({ [about[answer.code] ?? 'form']: answer.message } as typeof errors);
    }
    onClose();
    onDone?.(answer.value);
    router.refresh();
  };
  const withError = Object.fromEntries(
    fields.flatMap((field) => (errors[field] ? [[field, { error: errors[field] }]] : [])),
  ) as Partial<Record<Field, { error: string }>>;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
      title={title}
      description={description}
    >
      <form ref={form} className={styles.form} onSubmit={submit} noValidate>
        {children?.(withError)}
        {reason === null ? null : (
          <TextField
            label="Reason"
            name="reason"
            help={reason}
            maxLength={500}
            autoComplete="off"
            {...(errors.reason ? { error: errors.reason } : {})}
          />
        )}
        {preview}
        {errors.form ? (
          <p role="alert" className={`t-body-sm ${styles.error}`}>
            {errors.form}
          </p>
        ) : null}
        <div className={forms.submit}>
          <Button onClick={close}>Cancel</Button>
          <Button type="submit" variant={destructive ? 'danger' : 'primary'} loading={busy}>
            {submitLabel}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
