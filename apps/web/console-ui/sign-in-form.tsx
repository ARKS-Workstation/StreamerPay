'use client';

import { Button, Icon } from '@sp/ui/components';
import { CircleAlert, KeyRound } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';

import styles from './console.module.css';
import { signInWithPasskey } from './passkey-client';

/**
 * Console sign-in (plan 3.4 Auth): one button, the passkey on this device or a security key. A
 * founder with one passkey goes on to add a second; everyone else to the queue. The shell is
 * another layout, so it renders afresh on the server with the new session.
 */
export function SignInForm() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const signIn = async () => {
    setBusy(true);
    setError(null);
    const result = await signInWithPasskey();
    if (!result.ok) {
      setError(result.message);
      setBusy(false);
      return;
    }
    router.replace(result.needsAnotherPasskey ? '/console/account?add' : '/console/queue');
  };
  return (
    <div className={styles.actions}>
      <Button variant="primary" icon={KeyRound} loading={busy} onClick={() => void signIn()}>
        Sign in with a passkey
      </Button>
      {error ? (
        <p className={`t-body-sm ${styles.error}`} role="alert">
          <Icon icon={CircleAlert} size={16} />
          {error}
        </p>
      ) : null}
    </div>
  );
}
