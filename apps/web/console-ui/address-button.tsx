'use client';

import { Button } from '@sp/ui/components';
import { useEffect, useRef, useState, type ReactNode } from 'react';

import styles from './console.module.css';

/**
 * A button that opens a dialog about one address, and what came of it, in words. Once nothing is
 * left to do there the button goes, and the words have the place that the keyboard was at.
 */
export function AddressButton({
  label,
  address,
  shown,
  dialog,
}: {
  label: string;
  /** Which address, for a reader who hears the button alone; a page can have one for each. */
  address?: string;
  /** There is something to do. */
  shown: boolean;
  dialog: (is: {
    open: boolean;
    onClose: () => void;
    onDone: (message: string) => void;
  }) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState('');
  const said = useRef<HTMLParagraphElement>(null);
  // Behind the open dialog nothing takes the focus.
  useEffect(() => {
    if (!shown && !open && status) said.current?.focus();
  }, [shown, open, status]);
  return (
    <>
      {shown ? (
        <div>
          <Button
            aria-label={address ? `${label}: ${address}` : undefined}
            onClick={() => setOpen(true)}
          >
            {label}
          </Button>
        </div>
      ) : null}
      <p
        ref={said}
        role="status"
        tabIndex={-1}
        className={status ? `t-body-sm ${styles.said}` : 'sp-visually-hidden'}
      >
        {status}
      </p>
      {dialog({ open, onClose: () => setOpen(false), onDone: setStatus })}
    </>
  );
}
