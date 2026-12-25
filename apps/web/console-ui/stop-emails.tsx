'use client';

import { Button, TextField } from '@sp/ui/components';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, type FormEvent } from 'react';

import { consoleRequest, LOST_QUESTION } from './console-request';
import styles from './console.module.css';
import { ReasonDialog } from './reason-dialog';

/**
 * Stops emails to somebody who asked a founder instead of pressing Unsubscribe (plan 3.7, 11.1): a
 * dialog that names the address, says what stops and asks why. The Leads page asks for the address;
 * a person's own page has a button.
 */
function StopDialog({
  address,
  onClose,
  onStopped,
}: {
  /** The address it is about; null while it is closed. */
  address: string | null;
  onClose: () => void;
  /** With what happened, in words; the page is read again meanwhile. */
  onStopped: (message: string) => void;
}) {
  const router = useRouter();
  return (
    <ReasonDialog
      open={address !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title="Stop emails to this address?"
      restatement={
        address
          ? `We stop invitations, news, tips and recaps to ${address}, and to any other address we have for them. Receipts, payout notices and codes they ask for still arrive. Only they can turn the rest back on.`
          : ''
      }
      confirmLabel="Stop emails"
      destructive
      onConfirm={async (reason) => {
        // Asked twice, it is done once: a second stop changes nothing.
        const answer = await consoleRequest<{ message: string }>(
          '/console/api/leads/stop',
          { email: address, reason },
          LOST_QUESTION,
        );
        if (!answer.ok) return answer.message;
        onStopped(answer.value.message);
        router.refresh();
        return undefined;
      }}
    />
  );
}

/** For any address: a founder types it. */
export function StopEmails() {
  const form = useRef<HTMLFormElement>(null);
  const [address, setAddress] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState('');

  const ask = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const typed = String(new FormData(event.currentTarget).get('email') ?? '').trim();
    setStatus('');
    if (/^\S+@\S+\.\S+$/.test(typed)) {
      setError(null);
      setAddress(typed);
      return;
    }
    setError('Type one email address.');
    form.current?.querySelector('input')?.focus();
  };

  return (
    <>
      <form ref={form} onSubmit={ask} noValidate>
        <TextField
          label="Email"
          name="email"
          type="email"
          autoComplete="off"
          maxLength={320}
          action={<Button type="submit">Stop emails</Button>}
          {...(error ? { error } : {})}
        />
      </form>
      <p role="status" className={status ? 't-body-sm' : 'sp-visually-hidden'}>
        {status}
      </p>
      <StopDialog
        address={address}
        onClose={() => setAddress(null)}
        onStopped={(message) => {
          form.current?.reset();
          setStatus(message);
        }}
      />
    </>
  );
}

/** For an address that the page is about. The button goes once nothing is left to stop there. */
export function StopEmailsButton({ address, stops }: { address: string; stops: boolean }) {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState('');
  const said = useRef<HTMLParagraphElement>(null);
  // What was done then has the place that the keyboard was at.
  useEffect(() => {
    if (!stops && status) said.current?.focus();
  }, [stops, status]);
  return (
    <>
      {stops ? (
        <div>
          <Button onClick={() => setOpen(true)}>Stop emails</Button>
        </div>
      ) : null}
      <p
        ref={said}
        role="status"
        tabIndex={-1}
        className={status ? `t-body-sm ${styles.said}` : 'sp-visually-hidden'}
      >
        {status}
      </p>
      <StopDialog
        address={open ? address : null}
        onClose={() => setOpen(false)}
        onStopped={setStatus}
      />
    </>
  );
}
