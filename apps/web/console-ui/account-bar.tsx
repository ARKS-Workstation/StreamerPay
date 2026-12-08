'use client';

import { Button } from '@sp/ui/components';
import { LogOut } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';

import styles from './console.module.css';

/** The top bar's right side: the signed-in founder (to their account page) and Sign out. */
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
      <a href="/console/account" className={`t-body-sm ${styles.founder}`}>
        {email}
      </a>
      <Button variant="ghost" size="sm" icon={LogOut} loading={busy} onClick={() => void signOut()}>
        Sign out
      </Button>
    </div>
  );
}
