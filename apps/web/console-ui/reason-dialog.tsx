'use client';

import { Button, Dialog, TextArea } from '@sp/ui/components';
import { useState, type ReactNode } from 'react';

/**
 * A console change that needs a reason (plan 3.8, design 7.2): the dialog restates exactly what
 * happens, asks why (it goes in the audit log), and the confirm button repeats the verb. Focus
 * starts in the reason; Esc or Cancel changes nothing. `children` go above the reason: a question
 * the change needs answered.
 */
export function ReasonDialog({
  open,
  onOpenChange,
  title,
  restatement,
  confirmLabel,
  destructive = false,
  reasonOptional = false,
  children,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  restatement: ReactNode;
  confirmLabel: string;
  destructive?: boolean;
  /** The change can go ahead without one; `onConfirm` then gets an empty string. */
  reasonOptional?: boolean;
  children?: ReactNode;
  /**
   * Returns an error to show, `false` when `children` show what is missing, or nothing when the
   * change is made.
   */
  onConfirm: (reason: string) => Promise<string | false | undefined>;
}) {
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const close = (next: boolean) => {
    if (busy) return;
    onOpenChange(next);
    if (!next) {
      setReason('');
      setError(null);
    }
  };
  const confirm = async () => {
    // One line: the audit log takes no line breaks.
    const why = reason.trim().replace(/\s+/g, ' ');
    if (!why && !reasonOptional) {
      setError('Say why, for the audit log.');
      return;
    }
    setBusy(true);
    setError(null);
    const problem = await onConfirm(why);
    setBusy(false);
    if (problem === false) return;
    if (problem) {
      setError(problem);
      return;
    }
    setReason('');
    onOpenChange(false);
  };
  return (
    <Dialog
      open={open}
      onOpenChange={close}
      title={title}
      description={restatement}
      footer={
        <>
          <Button variant="secondary" onClick={() => close(false)}>
            Cancel
          </Button>
          <Button
            variant={destructive ? 'danger' : 'primary'}
            loading={busy}
            onClick={() => void confirm()}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      {children}
      <TextArea
        label={reasonOptional ? 'Reason (optional)' : 'Reason'}
        help="Goes in the audit log, with your name."
        value={reason}
        maxLength={500}
        rows={3}
        autoFocus
        {...(error ? { error } : {})}
        onChange={(event) => setReason(event.target.value)}
      />
    </Dialog>
  );
}

/** POSTs JSON to a console route; returns the error message to show, or nothing on success. */
export async function consolePost(path: string, body: unknown): Promise<string | undefined> {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    credentials: 'same-origin',
  });
  if (response.ok) return undefined;
  const json = (await response.json().catch(() => null)) as { error?: { message?: string } } | null;
  return json?.error?.message ?? 'That didn’t work. Try again.';
}
