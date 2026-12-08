'use client';

import { Animated } from '@sp/ui/motion';
import {
  Button,
  ConfirmDialog,
  Dialog,
  TextField,
  ToastProvider,
  useToast,
  type ToastTone,
} from '@sp/ui/components';

import styles from './design.module.css';

/** Dialogs, confirms and toasts (design 7.2), on the site and in the console scope. */
const TOASTS: { tone: ToastTone; title: string; body?: string }[] = [
  { tone: 'info', title: 'Test alert sent.', body: 'Check OBS.' },
  { tone: 'success', title: 'Link made.' },
  { tone: 'warning', title: 'Your link is missing on one video.' },
  { tone: 'danger', title: "Can't reach StreamerPay.", body: "We'll retry in 10 seconds." },
];

function ToastButtons() {
  const toast = useToast();
  return (
    <div className={styles.row}>
      {TOASTS.map((t) => (
        <Button key={t.tone} onClick={() => toast(t)} data-toast-trigger={t.tone}>
          {t.tone} toast
        </Button>
      ))}
      <Button
        onClick={() =>
          ['One', 'Two', 'Three', 'Four'].forEach((title) => toast({ title: `${title}.` }))
        }
        data-toast-trigger="four"
      >
        Four at once
      </Button>
    </div>
  );
}

function Dialogs({ scope }: { scope: string }) {
  return (
    <div className={styles.row}>
      <Dialog
        trigger={<Button data-dialog-trigger={`${scope}:default`}>Add bank details</Button>}
        title="Bank details"
        description="Paid by bank transfer; we cover the transfer fee."
        footer={<Button variant="primary">Save details</Button>}
      >
        <TextField label="IBAN" placeholder="SE45 5000 0000 0583 9825 7466" />
      </Dialog>
      <ConfirmDialog
        trigger={<Button data-dialog-trigger={`${scope}:confirm`}>Regenerate URL</Button>}
        title="Regenerate the overlay URL?"
        description="The old URL stops working right away. Paste the new one into OBS."
        confirmLabel="Regenerate URL"
        onConfirm={() => new Promise((resolve) => setTimeout(resolve, 600))}
      />
      <ConfirmDialog
        trigger={
          <Button variant="danger" data-dialog-trigger={`${scope}:destructive`}>
            Mark batch paid
          </Button>
        }
        title="Mark this batch paid?"
        restatement="Mark batch 2027-02 paid: 214 transfers, $18,240.11"
        confirmLabel="Mark paid"
        destructive
        onConfirm={() => undefined}
      />
    </div>
  );
}

export function LayerGallery() {
  return (
    <ToastProvider>
      <div className={styles.layerGallery}>
        <Dialogs scope="site" />
        <ToastButtons />
        <h3 className={`t-eyebrow ${styles.groupTitle}`}>In the console (appears at once)</h3>
        <Animated animated={false}>
          <Dialogs scope="console" />
        </Animated>
      </div>
    </ToastProvider>
  );
}
