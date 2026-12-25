'use client';

import { Button, TextField } from '@sp/ui/components';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, type FormEvent } from 'react';

import styles from './new-address.module.css';
import { askNewAddress } from './save-setting';

/** What the page itself answers, once it is asked for again: a sign-in, or nothing to change. */
const PAGE_KNOWS = new Set(['signed_out', 'sign_in_again', 'not_stopped']);

/**
 * Asks a creator for an address that works, and sends a link there. Once it is sent, what to do
 * next takes the form's place and the focus.
 */
export function NewAddressForm({
  linkHours,
}: {
  /** How long the emailed link works. */
  linkHours: number;
}) {
  const { refresh } = useRouter();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [sent, setSent] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const message = useRef<HTMLParagraphElement>(null);
  const shown = useRef(sent);
  // Whichever has taken the other's place takes the focus, so the keyboard never loses its own.
  useEffect(() => {
    if (shown.current === sent) return;
    shown.current = sent;
    (sent ? message : field).current?.focus();
  }, [sent]);

  const send = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const input = field.current;
    if (busy || !input) return;
    setBusy(true);
    const result = await askNewAddress(input.value);
    setBusy(false);
    if (result.ok) {
      setProblem(undefined);
      setSent(true);
      return;
    }
    setProblem(result.message);
    if (PAGE_KNOWS.has(result.code)) refresh();
    else input.focus();
  };

  if (sent) {
    return (
      <div className={styles.form} data-new-address="sent">
        <p ref={message} tabIndex={-1} className="t-body">
          We sent a link to that address. Open it in this browser. It works for {linkHours} hours.
        </p>
        <Button onClick={() => setSent(false)}>Use a different address</Button>
      </div>
    );
  }
  return (
    <form
      method="post"
      aria-label="New email address"
      className={styles.form}
      data-new-address="form"
      onSubmit={(event) => void send(event)}
      noValidate
    >
      <TextField
        ref={field}
        label="New email"
        type="email"
        name="email"
        autoComplete="email"
        maxLength={254}
        required
        error={problem}
      />
      <Button type="submit" variant="primary" loading={busy}>
        Send the link
      </Button>
    </form>
  );
}
