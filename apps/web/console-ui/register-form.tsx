'use client';

import { Button, Icon, TextField } from '@sp/ui/components';
import { CircleAlert, KeyRound } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';

import styles from './console.module.css';
import { registerPasskey } from './passkey-client';

/**
 * Registering a passkey through a one-time link (an invite or a recovery, plan 3.9). The link's
 * token travels after `#`, so it never reaches a server log; it is read once and taken out of the
 * address bar. Success signs the founder in, and the account page asks for a second passkey.
 */
export function RegisterForm() {
  const router = useRouter();
  const [token, setToken] = useState<string | null | undefined>(undefined);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Read once from the address bar on arrival, then taken out of it (and of history). The ref
  // keeps that first read when an effect runs again (React's development double run included).
  const read = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (read.current === undefined) {
      read.current = window.location.hash.slice(1) || null;
      if (read.current) window.history.replaceState(null, '', window.location.pathname);
    }
    setToken(read.current);
  }, []);

  if (token === undefined) return null;
  if (token === null) {
    return (
      <p className={`t-body ${styles.error}`} role="alert">
        <Icon icon={CircleAlert} size={16} />
        This link is incomplete. Open the whole link from the message, or ask another owner for a
        new one.
      </p>
    );
  }

  const register = async () => {
    setBusy(true);
    setError(null);
    const result = await registerPasskey({ link: token, name });
    if (!result.ok) {
      setError(result.message);
      setBusy(false);
      return;
    }
    router.replace('/console/account?add');
  };

  return (
    <form
      className={styles.form}
      onSubmit={(event) => {
        event.preventDefault();
        void register();
      }}
    >
      <TextField
        label="Passkey name"
        help="So you can tell your passkeys apart, like MacBook or YubiKey. Optional."
        value={name}
        maxLength={64}
        onChange={(event) => setName(event.target.value)}
      />
      <div className={styles.actions}>
        <Button type="submit" variant="primary" icon={KeyRound} loading={busy}>
          Create passkey
        </Button>
        {error ? (
          <p className={`t-body-sm ${styles.error}`} role="alert">
            <Icon icon={CircleAlert} size={16} />
            {error}
          </p>
        ) : null}
      </div>
    </form>
  );
}
