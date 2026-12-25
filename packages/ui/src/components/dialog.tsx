'use client';

import * as RadixDialog from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import { useInsertionEffect, useRef, useState, type ReactNode, type RefObject } from 'react';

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
  side = false,
  onOpenAutoFocus,
  returnFocus,
}: {
  title: string;
  description?: ReactNode;
  children?: ReactNode;
  /** A close button in the corner; confirms have Cancel instead. */
  closeLabel?: string;
  side?: boolean;
  onOpenAutoFocus?: (event: Event) => void;
  returnFocus?: RefObject<HTMLElement | null>;
}) {
  const animated = useAnimated() ? 'true' : 'false';
  return (
    <RadixDialog.Portal>
      <RadixDialog.Overlay className={`sp-scrim ${styles.scrim}`} data-animated={animated} />
      <RadixDialog.Content
        className={`sp-dialog ${styles.content}`}
        data-animated={animated}
        data-side={side ? '' : undefined}
        {...(onOpenAutoFocus ? { onOpenAutoFocus } : {})}
        {...(returnFocus
          ? {
              onCloseAutoFocus: (event: Event) => {
                event.preventDefault();
                returnFocus.current?.focus();
              },
            }
          : {})}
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

/**
 * Notes where the keyboard was before the dialog that it is in took it. That is ahead of every
 * other effect: a field with `autoFocus` has the keyboard by the time those run.
 */
function KeyboardWas({ hereRef }: { hereRef: RefObject<HTMLElement | null> }) {
  useInsertionEffect(() => {
    hereRef.current = document.activeElement as HTMLElement | null;
  }, [hereRef]);
  return null;
}

/** Puts the keyboard on the open dialog itself. */
function startOnPanel(event: Event): void {
  event.preventDefault();
  (event.target as HTMLElement).focus();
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
  returnFocus,
  toRead = false,
  side = false,
  closeLabel = 'Close',
}: {
  trigger?: ReactNode;
  title: string;
  description?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /**
   * Where focus goes when it closes, for a dialog that no trigger opened: without this, back to
   * where it was.
   */
  returnFocus?: RefObject<HTMLElement | null>;
  /**
   * A dialog to read rather than to act in: the keyboard starts on the panel, at the top, not on
   * a link or a button further down.
   */
  toRead?: boolean;
  /**
   * A side sheet (design 7.3 Help pages): along the right edge, as high as the screen, and a high
   * bottom sheet on a phone. It takes one child, which fills what the title leaves and scrolls.
   */
  side?: boolean;
  closeLabel?: string;
}) {
  const before = useRef<HTMLElement>(null);
  return (
    <RadixDialog.Root
      {...(open !== undefined ? { open } : {})}
      {...(onOpenChange ? { onOpenChange } : {})}
    >
      {trigger ? <RadixDialog.Trigger asChild>{trigger}</RadixDialog.Trigger> : null}
      <Layer
        title={title}
        description={description}
        closeLabel={closeLabel}
        side={side}
        {...(trigger && !returnFocus ? {} : { returnFocus: returnFocus ?? before })}
        {...(toRead ? { onOpenAutoFocus: startOnPanel } : {})}
      >
        <KeyboardWas hereRef={before} />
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
  open: shown,
  onOpenChange,
  title,
  description,
  restatement,
  confirmLabel,
  cancelLabel = 'Cancel',
  destructive = false,
  onConfirm,
}: {
  /** What opens it; without one, `open` and `onOpenChange` do. */
  trigger?: ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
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
  const [own, setOwn] = useState(false);
  const open = shown ?? own;
  const setOpen = (next: boolean) => {
    setOwn(next);
    onOpenChange?.(next);
  };
  const [busy, setBusy] = useState(false);
  const cancel = useRef<HTMLButtonElement>(null);
  /** Where the keyboard was, to go back to when no trigger opened the dialog. */
  const before = useRef<HTMLElement>(null);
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
      {trigger ? <RadixDialog.Trigger asChild>{trigger}</RadixDialog.Trigger> : null}
      <Layer
        title={title}
        description={description}
        onOpenAutoFocus={(event) => {
          before.current = document.activeElement as HTMLElement | null;
          if (!destructive) return;
          event.preventDefault();
          cancel.current?.focus();
        }}
        {...(trigger ? {} : { returnFocus: before })}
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
