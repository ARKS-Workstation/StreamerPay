'use client';

import { Switch } from '@sp/ui/components';

import { useSetting } from '../dashboard-ui/use-setting';
import { consoleRequest } from './console-request';

/** Switches the single keys on or off for the founder who is signed in (WCAG 2.1.4). */
export function ShortcutSetting({ on }: { on: boolean }) {
  const [shown, choose] = useSetting(on, async (next) => {
    const answer = await consoleRequest('/console/api/account/shortcuts', { on: next });
    return answer.ok ? { ok: true } : { ok: false, code: answer.code, message: answer.message };
  });
  return (
    <Switch
      label="Single-key shortcuts"
      note="Press ? to see them. The search, with Ctrl or Cmd and K, works either way."
      checked={shown}
      onCheckedChange={choose}
    />
  );
}
