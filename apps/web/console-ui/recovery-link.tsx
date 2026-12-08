'use client';

import { Button, CopyField, Dialog, TextArea } from '@sp/ui/components';
import { LifeBuoy } from 'lucide-react';
import { useState } from 'react';

import styles from './console.module.css';

/**
 * An owner gives another owner who lost their passkeys a recovery link (plan 3.9, M0.24b): a
 * reason for the audit log, then the link, shown once. It works once, within a day, registers a
 * new passkey and ends the other owner's sessions. Masked on screen until revealed; Copy works.
 */
export function RecoveryLink({ ownerId, email }: { ownerId: string; email: string }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [issued, setIssued] = useState<{ url: string; expiresAt: string } | null>(null);

  const reset = (next: boolean) => {
    setOpen(next);
    if (!next) {
      setReason('');
      setError(null);
      setIssued(null);
    }
  };

  const issue = async () => {
    if (!reason.trim()) {
      setError('Say why, for the audit log.');
      return;
    }
    setBusy(true);
    setError(null);
    const response = await fetch(`/console/api/founders/${ownerId}/recovery-link`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: reason.trim() }),
      credentials: 'same-origin',
    });
    const json = (await response.json().catch(() => null)) as {
      url?: string;
      expiresAt?: string;
      error?: { message?: string };
    } | null;
    setBusy(false);
    if (!response.ok || !json?.url || !json.expiresAt) {
      setError(json?.error?.message ?? 'The link could not be made. Try again.');
      return;
    }
    setIssued({ url: json.url, expiresAt: json.expiresAt });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={reset}
      trigger={
        <Button variant="secondary" size="sm" icon={LifeBuoy}>
          Recovery link
        </Button>
      }
      title={`Recovery link for ${email}`}
      description={
        issued
          ? undefined
          : 'For an owner who lost their passkeys. The link works once, within a day, registers a new passkey and signs them out everywhere else.'
      }
      footer={
        issued ? (
          <Button variant="primary" onClick={() => reset(false)}>
            Done
          </Button>
        ) : (
          <>
            <Button variant="secondary" onClick={() => reset(false)}>
              Cancel
            </Button>
            <Button variant="primary" loading={busy} onClick={() => void issue()}>
              Make the link
            </Button>
          </>
        )
      }
    >
      {issued ? (
        <div className={styles.issued}>
          <CopyField label="Recovery link" value={issued.url} secret />
          <p className="t-body-sm">
            It works once, until {new Date(issued.expiresAt).toUTCString()}. Send it to {email}{' '}
            yourself, over a channel you trust. It is not shown again.
          </p>
        </div>
      ) : (
        <TextArea
          label="Reason"
          help="Goes in the audit log, with your name."
          value={reason}
          maxLength={500}
          rows={3}
          {...(error ? { error } : {})}
          onChange={(event) => setReason(event.target.value)}
        />
      )}
    </Dialog>
  );
}
