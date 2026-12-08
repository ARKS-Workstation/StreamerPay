import type { ServiceEnvironment } from '@sp/config';

import styles from './chrome.module.css';

/**
 * The environment strip (design 7.2 Ops console): a 24px info-coloured strip across the top of
 * the console reading the environment's name, "STAGING" on staging, so a founder never mistakes
 * a test console for the real one. Production shows nothing.
 */
export function EnvironmentStrip({ environment }: { environment: ServiceEnvironment['APP_ENV'] }) {
  if (environment === 'production') return null;
  return (
    <div className={`t-eyebrow ${styles.environmentStrip}`} data-environment-strip={environment}>
      {environment.toUpperCase()}
    </div>
  );
}
