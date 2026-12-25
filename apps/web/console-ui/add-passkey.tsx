'use client';

import { Button, Icon, TextField } from '@sp/ui/components';
import { CircleAlert, Plus } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';

import styles from './console.module.css';
import { registerPasskey } from './passkey-client';

/** Adds another passkey for the signed-in founder (plan 3.9: at least two each). */
export function AddPasskey({ autoFocus = false }: { autoFocus?: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [added, setAdded] = useState(false);

  // The field is read on submit, not kept in state, so what was typed before the page finished
  // loading still counts.
  const add = async (form: HTMLFormElement) => {
    setBusy(true);
    setError(null);
    setAdded(false);
    const name = new FormData(form).get('name');
    const result = await registerPasskey({ name: typeof name === 'string' ? name : '' });
    setBusy(false);
    if (!result.ok) {
      setError(result.message);
      return;
    }
    form.reset();
    setAdded(true);
    router.refresh();
  };

  return (
    <form
      className={styles.inlineForm}
      onSubmit={(event) => {
        event.preventDefault();
        void add(event.currentTarget);
      }}
    >
      <TextField
        label="Name for the new passkey (optional)"
        placeholder="MacBook, YubiKey"
        help="First you confirm it with a passkey you have, then you make the new one."
        name="name"
        maxLength={64}
        autoFocus={autoFocus}
      />
      <Button type="submit" variant="secondary" size="sm" icon={Plus} loading={busy}>
        Add a passkey
      </Button>
      <span className="sp-visually-hidden" role="status">
        {added ? 'Passkey added.' : ''}
      </span>
      {error ? (
        <p className={`t-body-sm ${styles.error}`} role="alert">
          <Icon icon={CircleAlert} size={16} />
          {error}
        </p>
      ) : null}
    </form>
  );
}
