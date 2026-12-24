import { Keycap } from '@sp/ui/components';

import styles from '../../../dashboard-ui/dashboard.module.css';
import { SHORTCUTS_ID } from '../../../dashboard-ui/places';
import { SettingSwitch } from '../../../dashboard-ui/setting-switch';
import { dashboardCreator, dashboardFrame } from '../../../lib/dashboard-viewer';
import { privatePageMetadata } from '../../../lib/metadata';

export const metadata = privatePageMetadata('Settings');

/** Dashboard Settings (plan 9.4, design 7.3). */
export default async function SettingsPage() {
  await dashboardCreator();
  const { settings } = await dashboardFrame();
  return (
    <div className={styles.page}>
      <h1 className="t-h2">Settings</h1>
      <section id={SHORTCUTS_ID} className={styles.section} aria-labelledby="shortcuts-title">
        <h2 id="shortcuts-title" className="t-h4">
          Keyboard
        </h2>
        <SettingSwitch
          setting="shortcuts"
          on={settings.shortcuts}
          label="Keyboard shortcuts"
          note={
            settings.shortcuts ? (
              <>
                Press <Keycap>?</Keycap> on any dashboard page to see them.
              </>
            ) : (
              'Off: no key does anything on its own.'
            )
          }
        />
      </section>
    </div>
  );
}
