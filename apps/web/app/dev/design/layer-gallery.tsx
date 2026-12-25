'use client';

import { Animated } from '@sp/ui/motion';
import {
  Button,
  CommandPalette,
  ConfirmDialog,
  Dialog,
  TextField,
  ToastProvider,
  useToast,
  type PaletteGroup,
  type ToastTone,
} from '@sp/ui/components';
import { Inbox, Receipt, Users } from 'lucide-react';
import { useRef, useState } from 'react';

import styles from './design.module.css';

/** Dialogs, confirms, toasts and the palette (design 7.2), on the site and in the console scope. */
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

const FOUND: readonly PaletteGroup[] = [
  { title: 'Pages', items: [{ id: 'queue', label: 'Queue', icon: Inbox, keys: ['g', 'q'] }] },
  {
    title: 'Creators',
    items: [{ id: 'maya', label: 'Maya', note: '@maya · MAYA · Open', icon: Users }],
  },
  {
    title: 'Orders',
    items: [{ id: 'order', label: 'Horror game', note: 'Paid on Mar 3, 2027', icon: Receipt }],
  },
];

/** The console's palette: what is typed narrows the names down here. */
function Palette() {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const button = useRef<HTMLButtonElement>(null);
  const has = (label: string) => label.toLowerCase().includes(query.trim().toLowerCase());
  return (
    <div className={styles.row}>
      <Button ref={button} onClick={() => setOpen(true)} data-dialog-trigger="console:palette">
        Search the console
      </Button>
      <CommandPalette
        open={open}
        onOpenChange={setOpen}
        label="Search the console"
        placeholder="A page, a name, an address, a code, an order’s ID"
        query={query}
        onQueryChange={setQuery}
        groups={FOUND.map(({ title, items }) => ({
          title,
          items: items.filter(({ label }) => has(label)),
        }))}
        onPick={() => setOpen(false)}
        returnFocus={button}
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
          <Palette />
        </Animated>
      </div>
    </ToastProvider>
  );
}
