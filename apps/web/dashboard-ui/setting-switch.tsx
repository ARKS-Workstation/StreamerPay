'use client';

import { Switch, useToast } from '@sp/ui/components';
import { useRouter } from 'next/navigation';
import { useRef, useState, type ReactNode } from 'react';

import type { SettingChange } from '../lib/dashboard-settings';
import { saveSetting } from './save-setting';

/**
 * One of the creator's settings as a switch (design 7.3): it moves at once and is saved behind
 * it, one change after the other. When a change cannot be saved it goes back, and says so.
 */
export function SettingSwitch({
  setting,
  on,
  label,
  note,
}: {
  setting: SettingChange['setting'];
  /** What is saved. */
  on: boolean;
  label: string;
  note?: ReactNode;
}) {
  const router = useRouter();
  const toast = useToast();
  const [shown, setShown] = useState(on);
  const [saved, setSaved] = useState(on);
  if (saved !== on) {
    setSaved(on);
    setShown(on);
  }
  const saving = useRef<Promise<unknown>>(Promise.resolve());
  const change = (next: boolean) => {
    setShown(next);
    saving.current = saving.current.then(async () => {
      const result = await saveSetting({ setting, on: next });
      if (result.ok) {
        router.refresh();
        return;
      }
      setShown(!next);
      toast({ tone: 'danger', title: 'We didn’t save that.', body: result.message });
    });
  };
  return <Switch label={label} note={note} checked={shown} onCheckedChange={change} />;
}
