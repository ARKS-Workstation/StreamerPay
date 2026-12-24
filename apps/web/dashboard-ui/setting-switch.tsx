'use client';

import { Switch } from '@sp/ui/components';
import type { ReactNode } from 'react';

import type { SettingChange } from '../lib/dashboard-settings';
import { saveSetting } from './save-setting';
import { useSetting } from './use-setting';

/** One of the creator's settings as a switch (design 7.3). */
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
  const [shown, choose] = useSetting(on, (next) => saveSetting({ setting, on: next }));
  return <Switch label={label} note={note} checked={shown} onCheckedChange={choose} />;
}
