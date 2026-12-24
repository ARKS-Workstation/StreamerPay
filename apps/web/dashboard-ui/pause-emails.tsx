'use client';

import { Button, useToast } from '@sp/ui/components';
import { CirclePause } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';

import { saveSetting } from './save-setting';
import styles from './settings.module.css';

/**
 * The one-click pause (T32, design 7.3): one press holds back tips, recaps and playtest
 * invitations for 30 days, and the page says until when; another press ends it.
 */
export function PauseEmails({
  days,
  until,
}: {
  days: number;
  /** The day the pause ends, as the reader writes it; null while nothing is paused. */
  until: string | null;
}) {
  const router = useRouter();
  const toast = useToast();
  const [saving, setSaving] = useState(false);
  const [refreshing, startRefresh] = useTransition();
  const change = async (paused: boolean) => {
    setSaving(true);
    const result = await saveSetting({ setting: 'mailPaused', on: paused });
    setSaving(false);
    if (result.ok) startRefresh(() => router.refresh());
    else toast({ tone: 'danger', title: 'We didn’t save that.', body: result.message });
  };
  return (
    <div className={styles.pause} data-mail-paused={until ? '' : undefined}>
      <div role="status">
        {until ? (
          <p className={`t-body sp-fade-in ${styles.paused}`}>
            <CirclePause aria-hidden size={20} className={styles.pausedIcon} />
            <span>
              Paused until <span data-paused-until="">{until}</span>.
            </span>
          </p>
        ) : null}
      </div>
      <Button loading={saving || refreshing} onClick={() => void change(!until)}>
        {until ? 'Start emails again' : `Pause emails for ${days} days`}
      </Button>
      <p className={`t-body-sm ${styles.quiet}`}>
        {until
          ? 'Receipts and payout notices still arrive.'
          : 'No tips, recaps or playtest builds until then. Receipts and payout notices still arrive.'}
      </p>
    </div>
  );
}
