'use client';

import { Button, SegmentedControl, TextField } from '@sp/ui/components';
import { useRouter } from 'next/navigation';
import { useState } from 'react';

import styles from './console.module.css';
import { consolePost } from './console-request';
import { ReasonDialog } from './reason-dialog';

type Level = 'info' | 'warning' | 'danger';

const LEVELS: readonly { value: Level; label: string }[] = [
  { value: 'info', label: 'Info' },
  { value: 'warning', label: 'Warning' },
  { value: 'danger', label: 'Danger' },
];

/**
 * The site's status banner (plan 3.8, the runbook's status message): one sentence under the header
 * in every layout, with a level and an optional link; danger cannot be dismissed. Showing or hiding
 * it needs a reason, like the switches.
 */
export function BannerForm({
  shown,
  message: storedMessage,
  level: storedLevel,
  link: storedLink,
}: {
  shown: boolean;
  message: string;
  level: Level;
  link: string;
}) {
  const router = useRouter();
  const [message, setMessage] = useState(storedMessage);
  const [level, setLevel] = useState<Level>(storedLevel);
  const [link, setLink] = useState(storedLink);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<'show' | 'hide' | null>(null);

  return (
    <form
      className={styles.form}
      onSubmit={(event) => {
        event.preventDefault();
        if (!message.trim()) {
          setError('Write the one sentence every page will show.');
          return;
        }
        setError(null);
        setConfirming('show');
      }}
    >
      <TextField
        label="Message"
        help="One plain sentence. Say whether money moved."
        value={message}
        maxLength={200}
        {...(error ? { error } : {})}
        onChange={(event) => setMessage(event.target.value)}
      />
      <SegmentedControl
        label="Level"
        name="level"
        options={LEVELS}
        value={level}
        onChange={setLevel}
      />
      <TextField
        label="Link (optional)"
        help="A path on the site, like /status, or an https link."
        value={link}
        maxLength={300}
        onChange={(event) => setLink(event.target.value)}
      />
      <div className={styles.buttonRow}>
        <Button type="submit" variant="primary" size="sm">
          {shown ? 'Update banner' : 'Show banner'}
        </Button>
        {shown ? (
          <Button variant="secondary" size="sm" onClick={() => setConfirming('hide')}>
            Hide banner
          </Button>
        ) : null}
      </div>
      {confirming ? (
        <ReasonDialog
          open
          onOpenChange={(open) => {
            if (!open) setConfirming(null);
          }}
          title={confirming === 'show' ? 'Show this banner on every page?' : 'Hide the banner?'}
          restatement={
            confirming === 'show'
              ? `Every page shows “${message.trim()}” as ${level} within 10 seconds${level === 'danger' ? ', and nobody can dismiss it' : ''}.`
              : 'The banner leaves every page within 10 seconds.'
          }
          confirmLabel={confirming === 'show' ? 'Show banner' : 'Hide banner'}
          onConfirm={async (reason) => {
            const problem = await consolePost('/console/api/status-banner', {
              banner:
                confirming === 'show'
                  ? { message: message.trim(), level, link: link.trim() || null }
                  : null,
              reason,
            });
            if (!problem) router.refresh();
            return problem;
          }}
        />
      ) : null}
    </form>
  );
}
