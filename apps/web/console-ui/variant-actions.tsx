'use client';

import { Button, Dialog, TextArea, TextField } from '@sp/ui/components';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';

import { ReasonDialog } from './reason-dialog';
import styles from './variants.module.css';

interface Wording {
  subject: string;
  preheader: string;
  body: string;
}

async function post(
  path: string,
  body: unknown,
): Promise<{ ok: true; id?: string } | { ok: false; error: string }> {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    credentials: 'same-origin',
  });
  const json = (await response.json().catch(() => null)) as {
    id?: string;
    error?: { message?: string };
  } | null;
  if (response.ok) return { ok: true, ...(json?.id ? { id: json.id } : {}) };
  return { ok: false, error: json?.error?.message ?? 'That didn’t work. Try again.' };
}

/**
 * The review page's fixed footer (design 7.2 Variant review): Approve (primary) and Retire
 * (secondary). Approve asks for the first name that signs the email and a reason; it is off, with
 * the reason shown, while the check finds a problem or the step already has three approved.
 */
export function VariantFooter({
  id,
  status,
  approveBlockedBy,
  signature,
  describe,
}: {
  id: string;
  status: 'draft' | 'approved' | 'retired';
  /** Why Approve is off, if it is. */
  approveBlockedBy: string | null;
  signature: string | null;
  /** What approving and retiring do, for the dialogs. */
  describe: string;
}) {
  const router = useRouter();
  const [approving, setApproving] = useState(false);
  const [retiring, setRetiring] = useState(false);
  const [name, setName] = useState(signature ?? '');
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const approve = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const signed = String(data.get('signature') ?? '').trim();
    const why = String(data.get('reason') ?? '').trim();
    if (!signed) return setError('Give the first name that signs this email.');
    if (!why) return setError('Say why, for the audit log.');
    setBusy(true);
    setError(null);
    const result = await post(`/console/api/variants/${id}/approve`, {
      signature: signed,
      reason: why,
    });
    setBusy(false);
    if (!result.ok) return setError(result.error);
    setApproving(false);
    router.refresh();
  };

  if (status === 'retired') return null;
  return (
    <div className={styles.footer} data-variant-footer="">
      {status === 'draft' ? (
        <Button
          variant="primary"
          onClick={() => setApproving(true)}
          {...(approveBlockedBy ? { disabledReason: approveBlockedBy } : {})}
        >
          Approve
        </Button>
      ) : null}
      <Button variant="secondary" onClick={() => setRetiring(true)}>
        Retire
      </Button>
      <Dialog
        open={approving}
        onOpenChange={(open) => {
          if (busy) return;
          setApproving(open);
          setError(null);
        }}
        title="Approve this variant?"
        description={`${describe} It starts going out with the next send of its step, signed with the name below.`}
      >
        <form className={styles.editor} onSubmit={approve} noValidate>
          <TextField
            label="Signed by"
            name="signature"
            help="Your first name, as the lead will see it."
            value={name}
            onChange={(event) => setName(event.target.value)}
            autoComplete="given-name"
            maxLength={40}
          />
          <TextField
            label="Reason"
            name="reason"
            help="It goes in the audit log."
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            maxLength={500}
            {...(error ? { error } : {})}
          />
          <div className={styles.footerButtons}>
            <Button type="submit" variant="primary" loading={busy}>
              Approve
            </Button>
          </div>
        </form>
      </Dialog>
      <ReasonDialog
        open={retiring}
        onOpenChange={setRetiring}
        title="Retire this variant?"
        restatement={`${describe} It is never sent again. It stays here as a record, and its slot frees up.`}
        confirmLabel="Retire"
        destructive
        onConfirm={async (why) => {
          const result = await post(`/console/api/variants/${id}/retire`, { reason: why });
          if (!result.ok) return result.error;
          router.refresh();
          return undefined;
        }}
      />
    </div>
  );
}

/**
 * Rewording (plan 11.6): a draft is edited in place; an approved or retired variant is copied
 * into a new draft of its step. Drafts may fail the check; only approval needs a clean one.
 */
export function VariantEditor({
  id,
  status,
  wording,
}: {
  id: string;
  status: 'draft' | 'approved' | 'retired';
  wording: Wording;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const isDraft = status === 'draft';

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const value = (key: string) => String(data.get(key) ?? '').trim();
    if (!value('subject') || !value('preheader') || !value('body')) {
      return setError('Fill in the subject, the preheader and the body.');
    }
    if (!value('reason')) return setError('Say why, for the audit log.');
    setBusy(true);
    setError(null);
    const result = await post('/console/api/variants', {
      ...(isDraft ? { id } : { from: id }),
      subject: value('subject'),
      preheader: value('preheader'),
      body: value('body'),
      reason: value('reason'),
    });
    setBusy(false);
    if (!result.ok) return setError(result.error);
    setOpen(false);
    if (!isDraft && result.id) router.push(`/console/messages/${result.id}`);
    else router.refresh();
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (busy) return;
        setOpen(next);
        setError(null);
      }}
      title={isDraft ? 'Edit this draft' : 'Copy to a new draft'}
      description="Write figures as slots, such as {{creator_share}} or {{per_sale.horror}}, and leave links out: the button is added for you. Separate paragraphs with a blank line."
      trigger={
        <Button variant="secondary" size="sm">
          {isDraft ? 'Edit draft' : 'Copy to a new draft'}
        </Button>
      }
    >
      <form className={styles.editor} onSubmit={save} noValidate>
        <TextField label="Subject" name="subject" defaultValue={wording.subject} maxLength={200} />
        <TextField
          label="Preheader"
          name="preheader"
          help="One sentence that adds to the subject."
          defaultValue={wording.preheader}
          maxLength={300}
        />
        <TextArea label="Body" name="body" defaultValue={wording.body} rows={12} maxLength={5000} />
        <TextField
          label="Reason"
          name="reason"
          help="It goes in the audit log."
          maxLength={500}
          {...(error ? { error } : {})}
        />
        <div className={styles.footerButtons}>
          <Button type="submit" variant="primary" loading={busy}>
            {isDraft ? 'Save draft' : 'Save as a new draft'}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
