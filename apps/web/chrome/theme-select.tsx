'use client';

import { SelectField } from '@sp/ui/components';
import type { ThemeSetting } from '@sp/ui/theme';
import { usePathname, useSearchParams } from 'next/navigation';
import { useRef } from 'react';

import styles from './chrome.module.css';

const OPTIONS = [
  { value: 'dark', label: 'Dark' },
  { value: 'light', label: 'Light' },
  { value: 'system', label: 'System' },
] as const;

/**
 * The footer's theme select for visitors who are not signed in (design 7.3; signed-in people
 * set it in Settings). A plain form to `/settings/theme`, which stores the cookie and comes back
 * to this page: choosing submits it; without JavaScript, Apply does.
 */
export function ThemeSelect({ current }: { current: ThemeSetting }) {
  const form = useRef<HTMLFormElement>(null);
  const pathname = usePathname();
  const search = useSearchParams().toString();
  return (
    <form
      ref={form}
      method="post"
      action="/settings/theme"
      className={styles.themeSelect}
      data-theme-select=""
    >
      <input type="hidden" name="returnTo" value={search ? `${pathname}?${search}` : pathname} />
      <SelectField
        label="Theme"
        name="theme"
        options={OPTIONS}
        defaultValue={current}
        onChange={() => form.current?.requestSubmit()}
      />
      <noscript>
        <button type="submit" className={styles.themeApply}>
          Apply
        </button>
      </noscript>
    </form>
  );
}
