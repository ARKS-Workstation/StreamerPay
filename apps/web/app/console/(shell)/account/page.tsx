import { MIN_FOUNDER_PASSKEYS, RELEASE_TOKEN_HOURS } from '@sp/config';
import { founderShortcuts, listFounderPasskeys, listFounders, liveReleaseToken } from '@sp/db';
import { formatDate, formatTime } from '@sp/ui/format';
import type { Metadata } from 'next';

import styles from '../../../../console-ui/console.module.css';
import { AddPasskey } from '../../../../console-ui/add-passkey';
import { OwnerTable, PasskeyTable } from '../../../../console-ui/account-tables';
import { ReleaseToken } from '../../../../console-ui/release-token';
import { ShortcutSetting } from '../../../../console-ui/shortcut-setting';
import { requireConsoleViewer } from '../../../../lib/console-viewer';
import { webSql } from '../../../../lib/db';
import { readerDateContext } from '../../../../lib/reader';

export const metadata: Metadata = { title: 'Account · Console · StreamerPay' };

/**
 * The signed-in founder's passkeys, with Add (plan 3.9 asks for two each), their release token for
 * `release-cli` (8.4), whether single keys do something for them (design 8.2), and the owners, with
 * a recovery link for any other owner who lost theirs (M0.24b). `?add` arrives from sign-in or registration while a second passkey is missing, and puts
 * the cursor in the form.
 */
export default async function AccountPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const viewer = await requireConsoleViewer();
  const sql = webSql();
  const [passkeys, shortcuts, token, founders, dates, query] = await Promise.all([
    listFounderPasskeys(sql, viewer.founder.userId),
    founderShortcuts(sql, viewer.founder.userId),
    liveReleaseToken(sql, viewer.founder.userId, new Date()),
    listFounders(sql),
    readerDateContext(),
    searchParams,
  ]);
  const date = (at: Date | null) => (at ? formatDate(at, dates) : 'Never');
  const time = (at: Date) => formatTime(at, dates);
  const count = passkeys?.length ?? 0;
  const needsMore = count < MIN_FOUNDER_PASSKEYS;
  return (
    <div className={styles.page}>
      <h1 className="t-h2">Account</h1>
      <section className={styles.section} aria-labelledby="passkeys">
        <h2 className="t-h3" id="passkeys">
          Your passkeys
        </h2>
        <p className={`t-body ${styles.muted}`}>
          {needsMore
            ? 'Add a second passkey on another device or a security key, so losing one never locks you out.'
            : 'Each passkey signs you in on its own. Keep at least two, on different devices.'}
        </p>
        <PasskeyTable
          rows={(passkeys ?? []).map((p) => ({
            id: p.id,
            name: p.name,
            added: date(p.createdAt),
            lastUsed: date(p.lastUsedAt),
          }))}
        />
        <AddPasskey autoFocus={needsMore && query.add !== undefined} />
      </section>
      <section className={styles.section} aria-labelledby="release-token">
        <h2 className="t-h3" id="release-token">
          Release token
        </h2>
        <p className={`t-body ${styles.muted}`}>
          For release-cli, which uploads a build and registers it here. A token works for{' '}
          {RELEASE_TOKEN_HOURS} hours and can’t publish anything.
        </p>
        <ReleaseToken
          dates={dates}
          live={
            token
              ? `Yours works until ${time(token.expiresAt)}. ${token.lastUsedAt ? `Last used at ${time(token.lastUsedAt)}.` : 'Not used yet.'}`
              : null
          }
        />
      </section>
      <section className={styles.section} aria-labelledby="shortcuts">
        <h2 className="t-h3" id="shortcuts">
          Keyboard shortcuts
        </h2>
        <ShortcutSetting on={shortcuts} />
      </section>
      <section className={styles.section} aria-labelledby="owners">
        <h2 className="t-h3" id="owners">
          Owners
        </h2>
        <p className={`t-body ${styles.muted}`}>
          Every owner has full access. If one loses their passkeys, give them a recovery link: it
          works once, within a day, and signs them out everywhere else.
        </p>
        <OwnerTable
          rows={founders.map((f) => ({
            userId: f.userId,
            email: f.email,
            passkeys: f.passkeys,
            added: date(f.addedAt),
            you: f.userId === viewer.founder.userId,
          }))}
        />
      </section>
    </div>
  );
}
