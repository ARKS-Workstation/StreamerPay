'use client';

import { Button, CopyField, Dialog, Icon, TextArea } from '@sp/ui/components';
import { formatTime, type DateContext } from '@sp/ui/format';
import { CircleAlert, KeyRound } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useRef, useState } from 'react';

import styles from './console.module.css';
import { consolePost } from './reason-dialog';

/**
 * A founder's release token (plan 8.4), which `release-cli` signs in with: a reason for the audit
 * log, then the token, shown once and masked until revealed. A new token ends the one before it,
 * and "End it now" ends it without another.
 */
export function ReleaseToken({
  live,
  dates,
}: {
  /** What there is to say about the token they have; null when they have none. */
  live: string | null;
  dates: DateContext;
}) {
  const router = useRouter();
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [issued, setIssued] = useState<{ token: string; until: string } | null>(null);
  const [ending, setEnding] = useState(false);
  const [endProblem, setEndProblem] = useState<string | null>(null);
  const [ended, setEnded] = useState(false);

  const change = (next: boolean) => {
    if (busy) return;
    setOpen(next);
    if (!next) {
      setReason('');
      setError(null);
      setIssued(null);
    }
  };

  const make = async () => {
    if (!reason.trim()) {
      setError('Say why, for the audit log.');
      return;
    }
    setBusy(true);
    setError(null);
    const response = await fetch('/console/api/release-token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: reason.trim() }),
      credentials: 'same-origin',
    }).catch(() => null);
    const json = (await response?.json().catch(() => null)) as {
      token?: string;
      expiresAt?: string;
      error?: { message?: string };
    } | null;
    setBusy(false);
    if (!response?.ok || !json?.token || !json.expiresAt) {
      setError(json?.error?.message ?? 'The token could not be made. Try again.');
      return;
    }
    setEnded(false);
    setEndProblem(null);
    setIssued({ token: json.token, until: formatTime(new Date(json.expiresAt), dates) });
    router.refresh();
  };

  const end = async () => {
    setEnding(true);
    setEndProblem(null);
    const problem = await consolePost('/console/api/release-token/end', {});
    setEnding(false);
    if (problem) {
      setEndProblem(problem);
      return;
    }
    setEnded(true);
    // The button that was pressed goes away with the token.
    trigger.current?.focus();
    router.refresh();
  };

  return (
    <>
      <p className="t-body" data-release-token={live ? 'live' : 'none'}>
        {live ?? 'You have none right now.'}
      </p>
      <div className={styles.buttonRow}>
        <Dialog
          open={open}
          onOpenChange={change}
          trigger={
            <Button ref={trigger} variant="secondary" size="sm" icon={KeyRound}>
              {live ? 'Make a new one' : 'Make a release token'}
            </Button>
          }
          title="Release token"
          description={
            issued
              ? undefined
              : 'Paste it into release-cli when it asks. It ends the one before it.'
          }
          footer={
            issued ? (
              <Button variant="primary" onClick={() => change(false)}>
                Done
              </Button>
            ) : (
              <>
                <Button variant="secondary" onClick={() => change(false)}>
                  Cancel
                </Button>
                <Button variant="primary" loading={busy} onClick={() => void make()}>
                  Make the token
                </Button>
              </>
            )
          }
        >
          {issued ? (
            <div className={styles.issued}>
              <CopyField label="Release token" value={issued.token} secret />
              <p className="t-body-sm">
                It works until {issued.until} and is not shown again. Paste it into the terminal and
                nowhere else.
              </p>
            </div>
          ) : (
            <TextArea
              label="Reason"
              help="Goes in the audit log, with your name."
              placeholder="Horror 1.0.3 for Windows"
              value={reason}
              maxLength={500}
              rows={3}
              {...(error ? { error } : {})}
              onChange={(event) => setReason(event.target.value)}
            />
          )}
        </Dialog>
        {live ? (
          <Button variant="secondary" size="sm" loading={ending} onClick={() => void end()}>
            End it now
          </Button>
        ) : null}
      </div>
      <span className="sp-visually-hidden" role="status">
        {ended ? 'Your release token has ended.' : ''}
      </span>
      {endProblem ? (
        <p className={`t-body-sm ${styles.error}`} role="alert">
          <Icon icon={CircleAlert} size={16} />
          {endProblem}
        </p>
      ) : null}
    </>
  );
}
