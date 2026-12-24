'use client';

import { Button, buttonClassName, Icon, IconButton } from '@sp/ui/components';
import { LogOut, UserRound } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';

import styles from './console.module.css';

/**
 * The top bar's right side: the signed-in founder (to their account page) and Sign out. On a
 * phone both are icons, so the bar fits; only the ones shown are in the accessibility tree.
 */
export function AccountBar({ email }: { email: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const signOut = async () => {
    setBusy(true);
    await fetch('/console/api/sign-out', { method: 'POST', credentials: 'same-origin' });
    router.replace('/console/sign-in');
    router.refresh();
  };
  return (
    <div className={styles.accountBar}>
      <a href="/console/account" className={`t-body-sm ${styles.founder} ${styles.wide}`}>
        {email}
      </a>
      <Button
        variant="ghost"
        size="sm"
        icon={LogOut}
        loading={busy}
        className={styles.wide}
        onClick={() => void signOut()}
      >
        Sign out
      </Button>
      <a
        href="/console/account"
        aria-label={`Account, ${email}`}
        className={buttonClassName('ghost', 'md', { iconOnly: true, className: styles.narrow })}
      >
        <Icon icon={UserRound} size={20} />
      </a>
      <IconButton
        icon={LogOut}
        label="Sign out"
        loading={busy}
        className={styles.narrow}
        onClick={() => void signOut()}
      />
    </div>
  );
}
