'use client';

import { Button, Dialog, TextArea, TextField } from '@sp/ui/components';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';

import { consolePost, consoleRequest } from './console-request';
import { ReasonDialog } from './reason-dialog';
import styles from './variants.module.css';

interface Wording {
  subject: string;
  preheader: string;
  body: string;
}

const NO_NAME = 'Give your first name.';

/**
 * The review page's fixed footer (design 7.2 Variant review): Approve (primary) and Retire
 * (secondary). Approve asks for the first name that signs the email and a reason; it is off, with
 * the reason shown, while the check finds a problem or the step already has three approved. A Launch
 * shows no signature (design 10.2), so there the name only says who approved it.
 */
export function VariantFooter({
  id,
  status,
  wording,
  approveBlockedBy,
  signature,
  signed,
  describe,
}: {
  id: string;
  status: 'draft' | 'approved' | 'retired';
  /** What the page shows: only this wording is approved, not one that somebody saved since. */
  wording: Wording;
  /** Why Approve is off, if it is. */
  approveBlockedBy: string | null;
  signature: string | null;
  /** Whether the email shows the name. */
  signed: boolean;
  /** What approving and retiring do, for the dialogs. */
  describe: string;
}) {
  const router = useRouter();
  // What the page showed as the dialog opened: a refresh behind it must not change what is approved.
  const [read, setRead] = useState<Wording | null>(null);
  const [retiring, setRetiring] = useState(false);
  const [name, setName] = useState(signature ?? '');
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const approve = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const by = String(data.get('signature') ?? '').trim();
    const why = String(data.get('reason') ?? '').trim();
    if (!by) return setError(signed ? 'Give the first name that signs this email.' : NO_NAME);
    if (!why) return setError('Say why, for the audit log.');
    setBusy(true);
    setError(null);
    const problem = await consolePost(`/console/api/variants/${id}/approve`, {
      signature: by,
      reason: why,
      read,
    });
    setBusy(false);
    // Refused or not, the page behind the dialog shows the variant as it is now.
    router.refresh();
    if (problem) return setError(problem);
    setRead(null);
  };

  if (status === 'retired') return null;
  return (
    <div className={styles.footer} data-variant-footer="">
      {status === 'draft' ? (
        <Button
          variant="primary"
          onClick={() => setRead(wording)}
          {...(approveBlockedBy ? { disabledReason: approveBlockedBy } : {})}
        >
          Approve
        </Button>
      ) : null}
      <Button variant="secondary" onClick={() => setRetiring(true)}>
        Retire
      </Button>
      <Dialog
        open={read !== null}
        onOpenChange={(open) => {
          if (busy || open) return;
          setRead(null);
          setError(null);
        }}
        title="Approve this variant?"
        description={`${describe} It starts going out with the next send of its step${signed ? ', signed with the name below' : ''}.`}
      >
        <form className={styles.editor} onSubmit={approve} noValidate>
          <TextField
            label={signed ? 'Signed by' : 'Approved by'}
            name="signature"
            help={
              signed
                ? 'Your first name, as the lead will see it.'
                : 'Your first name. This email has no signature.'
            }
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
          const problem = await consolePost(`/console/api/variants/${id}/retire`, { reason: why });
          if (!problem) router.refresh();
          return problem;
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
    const result = await consoleRequest<{ id?: string }>('/console/api/variants', {
      ...(isDraft ? { id } : { from: id }),
      subject: value('subject'),
      preheader: value('preheader'),
      body: value('body'),
      reason: value('reason'),
    });
    setBusy(false);
    if (!result.ok) return setError(result.message);
    setOpen(false);
    if (!isDraft && result.value.id) router.push(`/console/messages/${result.value.id}`);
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
