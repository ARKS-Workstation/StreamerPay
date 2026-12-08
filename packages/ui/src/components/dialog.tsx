'use client';

import * as RadixDialog from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import { useRef, useState, type ReactNode } from 'react';

import { useAnimated } from '../motion/animated';
import { Button } from './button';
import styles from './dialog.module.css';
import { IconButton } from './icon-button';

/**
 * Dialogs and sheets (design 7.2) on Radix: max 560px, a bottom sheet below the md breakpoint,
 * the title in `h4`, focus kept inside and returned to the trigger, Esc and the scrim close it.
 * They fade and scale in (sheets travel up), at once in the console (6.3).
 */

function Layer({
  title,
  description,
  children,
  closeLabel,
  onOpenAutoFocus,
}: {
  title: string;
  description?: ReactNode;
  children?: ReactNode;
  /** A close button in the corner; confirms have Cancel instead. */
  closeLabel?: string;
  onOpenAutoFocus?: (event: Event) => void;
}) {
  const animated = useAnimated() ? 'true' : 'false';
  return (
    <RadixDialog.Portal>
      <RadixDialog.Overlay className={`sp-scrim ${styles.scrim}`} data-animated={animated} />
      <RadixDialog.Content
        className={`sp-dialog ${styles.content}`}
        data-animated={animated}
        {...(onOpenAutoFocus ? { onOpenAutoFocus } : {})}
        {...(description ? {} : { 'aria-describedby': undefined })}
      >
        <RadixDialog.Title className={`t-h4 ${styles.title}`}>{title}</RadixDialog.Title>
        {description ? (
          <RadixDialog.Description className={`t-body ${styles.description}`}>
            {description}
          </RadixDialog.Description>
        ) : null}
        {children}
        {/* Last in the tab order (drawn in the corner), so opening a dialog lands on its content
            rather than on the close button and its tooltip. */}
        {closeLabel ? (
          <span className={styles.close}>
            <RadixDialog.Close asChild>
              <IconButton icon={X} label={closeLabel} size="sm" />
            </RadixDialog.Close>
          </span>
        ) : null}
      </RadixDialog.Content>
    </RadixDialog.Portal>
  );
}

/** A dialog with a trigger, a title and any content (forms, details). */
export function Dialog({
  trigger,
  title,
  description,
  children,
  footer,
  open,
  onOpenChange,
  closeLabel = 'Close',
}: {
  trigger?: ReactNode;
  title: string;
  description?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  closeLabel?: string;
}) {
  return (
    <RadixDialog.Root
      {...(open !== undefined ? { open } : {})}
      {...(onOpenChange ? { onOpenChange } : {})}
    >
      {trigger ? <RadixDialog.Trigger asChild>{trigger}</RadixDialog.Trigger> : null}
      <Layer title={title} description={description} closeLabel={closeLabel}>
        {children}
        {footer ? <div className={styles.footer}>{footer}</div> : null}
      </Layer>
    </RadixDialog.Root>
  );
}

/**
 * A confirm: what will happen, Cancel, and a confirm button that repeats the verb. A destructive
 * confirm restates exactly what happens ("Mark batch 2027-02 paid: 214 transfers, $18,240.11"),
 * uses the danger button, and starts focus on Cancel (design 7.2). `onConfirm` may be async: the
 * button shows the loader until it settles, then the dialog closes.
 */
export function ConfirmDialog({
  trigger,
  title,
  description,
  restatement,
  confirmLabel,
  cancelLabel = 'Cancel',
  destructive = false,
  onConfirm,
}: {
  trigger: ReactNode;
  title: string;
  description?: ReactNode;
  /** Exactly what happens, for a destructive confirm. */
  restatement?: ReactNode;
  /** The verb again: "Mark paid", "Regenerate URL". */
  confirmLabel: string;
  cancelLabel?: string;
  destructive?: boolean;
  onConfirm: () => void | Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const cancel = useRef<HTMLButtonElement>(null);
  const confirm = async () => {
    setBusy(true);
    try {
      await onConfirm();
      setOpen(false);
    } finally {
      setBusy(false);
    }
  };
  return (
    <RadixDialog.Root open={open} onOpenChange={(next) => !busy && setOpen(next)}>
      <RadixDialog.Trigger asChild>{trigger}</RadixDialog.Trigger>
      <Layer
        title={title}
        description={description}
        onOpenAutoFocus={(event) => {
          if (!destructive) return;
          event.preventDefault();
          cancel.current?.focus();
        }}
      >
        {restatement ? <p className={`t-body ${styles.restatement}`}>{restatement}</p> : null}
        <div className={styles.footer}>
          <RadixDialog.Close asChild>
            <Button ref={cancel} variant="secondary">
              {cancelLabel}
            </Button>
          </RadixDialog.Close>
          <Button
            variant={destructive ? 'danger' : 'primary'}
            loading={busy}
            onClick={() => void confirm()}
          >
            {confirmLabel}
          </Button>
        </div>
      </Layer>
    </RadixDialog.Root>
  );
}
