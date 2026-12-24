'use client';

import { Button, TextField } from '@sp/ui/components';
import { useRouter } from 'next/navigation';
import { useRef, useState, type FormEvent } from 'react';

import { consoleRequest, LOST_QUESTION } from './console-request';
import { ReasonDialog } from './reason-dialog';

/**
 * Stops emails to an address for somebody who asked a founder instead of pressing Unsubscribe
 * (plan 3.7, 11.1): the address, then a dialog that names it, says what stops and asks why.
 */
export function StopEmails() {
  const router = useRouter();
  const form = useRef<HTMLFormElement>(null);
  /** The address the dialog is about; null while it is closed. */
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
      <ReasonDialog
        open={address !== null}
        onOpenChange={(open) => {
          if (!open) setAddress(null);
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
          form.current?.reset();
          setStatus(answer.value.message);
          router.refresh();
          return undefined;
        }}
      />
    </>
  );
}
