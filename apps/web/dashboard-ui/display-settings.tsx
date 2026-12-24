'use client';

import { SegmentedControl } from '@sp/ui/components';
import { reducedMotion, type MotionSetting } from '@sp/ui/motion-setting';
import type { ThemeSetting } from '@sp/ui/theme';

import { saveCookieSetting } from './save-setting';
import { useSetting } from './use-setting';

const THEMES = [
  { value: 'dark', label: 'Dark' },
  { value: 'light', label: 'Light' },
  { value: 'system', label: 'System' },
] as const satisfies readonly { value: ThemeSetting; label: string }[];

const MOTIONS = [
  { value: 'system', label: 'System' },
  { value: 'reduce', label: 'Reduce' },
  { value: 'full', label: 'Full' },
] as const satisfies readonly { value: MotionSetting; label: string }[];

/** The page takes the new colours at once, cross-fading unless motion is reduced (design 6.2). */
function showTheme(theme: ThemeSetting): void {
  const change = () => {
    document.documentElement.dataset.theme = theme;
  };
  if (reducedMotion() || !('startViewTransition' in document)) change();
  else document.startViewTransition(change);
}

/** The theme and motion settings (design 6.4, 7.3, 12.3). They hold for this browser. */
export function DisplaySettings({ theme, motion }: { theme: ThemeSetting; motion: MotionSetting }) {
  const [shownTheme, chooseTheme] = useSetting(
    theme,
    (next) => saveCookieSetting('theme', next),
    showTheme,
  );
  const [shownMotion, chooseMotion] = useSetting(
    motion,
    (next) => saveCookieSetting('motion', next),
    (next) => {
      document.documentElement.dataset.motion = next;
    },
  );
  return (
    <>
      <SegmentedControl<ThemeSetting>
        label="Theme"
        showLabel
        name="theme"
        options={THEMES}
        value={shownTheme}
        onChange={chooseTheme}
      />
      <SegmentedControl<MotionSetting>
        label="Motion"
        showLabel
        name="motion"
        options={MOTIONS}
        value={shownMotion}
        onChange={chooseMotion}
      />
    </>
  );
}
