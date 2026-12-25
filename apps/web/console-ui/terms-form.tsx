'use client';

import type { TermsRule } from '@sp/domain';
import { Button, focusFirstInvalid, Radio, RadioGroup, TextArea } from '@sp/ui/components';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';

import type { ShownTerms, TermsProblem } from '../lib/terms-notice';
import { consolePost, consoleRequest, LOST_QUESTION, type RouteError } from './console-request';
import shared from './console.module.css';
import letters from './queue.module.css';
import { ReasonDialog } from './reason-dialog';

/** A kind of change, and the notice it asks for. */
export interface TermsRuleChoice {
  rule: TermsRule;
  label: string;
  note: string;
  /** Why it cannot be chosen, if it cannot. */
  disabledReason?: string;
}

interface Typed {
  rule: TermsRule;
  whatIsNew: string;
  why: string;
}

interface Refusal extends RouteError {
  problems?: readonly TermsProblem[];
}

type Errors = Partial<Record<TermsProblem['field'] | 'form', string>>;

/**
 * Announces the version of the Creator Terms that is on the site (29.2): what kind of change it is,
 * what is new and why, then the notice as every creator gets it. Only that dialog's button sends
 * it, and nothing takes it back.
 */
export function TermsForm({ rules, max }: { rules: readonly TermsRuleChoice[]; max: number }) {
  const router = useRouter();
  const form = useRef<HTMLFormElement>(null);
  const [errors, setErrors] = useState<Errors>({});
  const [busy, setBusy] = useState(false);
  /** The notice as the server showed it, for the words that it was made of. */
  const [shown, setShown] = useState<(ShownTerms & { typed: Typed }) | null>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (form.current && Object.keys(errors).length > 0) focusFirstInvalid(form.current);
  }, [errors]);

  const look = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const data = new FormData(event.currentTarget);
    const text = (key: string) => String(data.get(key) ?? '').trim();
    const rule = rules.find((choice) => choice.rule === text('rule'))?.rule;
    const missing: Errors = {
      ...(rule ? {} : { rule: 'Say what kind of change it is.' }),
      ...(text('whatIsNew') ? {} : { whatIsNew: 'Say what is new.' }),
      ...(text('why') ? {} : { why: 'Say why.' }),
    };
    if (!rule || Object.keys(missing).length > 0) return setErrors(missing);
    const typed = { rule, whatIsNew: text('whatIsNew'), why: text('why') };
    setBusy(true);
    setErrors({});
    const answer = await consoleRequest<ShownTerms, Refusal>(
      '/console/api/terms/check',
      typed,
      LOST_QUESTION,
    );
    setBusy(false);
    if (answer.ok) {
      setShown({ typed, ...answer.value });
      setOpen(true);
      return;
    }
    const found: Errors = {};
    for (const { field, says } of answer.error?.problems ?? []) {
      found[field] = found[field] ? `${found[field]}. ${says}` : says;
    }
    setErrors(Object.keys(found).length > 0 ? found : { form: answer.message });
  };

  const announce = async (reason: string) => {
    if (!shown) return undefined;
    const { typed, seen } = shown;
    const problem = await consolePost('/console/api/terms/announce', { ...typed, seen, reason });
    if (!problem) router.refresh();
    return problem;
  };

  return (
    <>
      <form ref={form} className={shared.form} onSubmit={(event) => void look(event)} noValidate>
        <RadioGroup
          legend="What kind of change is it?"
          {...(errors.rule ? { error: errors.rule } : {})}
        >
          {rules.map(({ rule, ...choice }) => (
            <Radio key={rule} name="rule" value={rule} {...choice} />
          ))}
        </RadioGroup>
        <TextArea
          label="What’s new"
          name="whatIsNew"
          help="In plain words, for every creator. Never name a buyer or another creator."
          rows={6}
          maxLength={max}
          {...(errors.whatIsNew ? { error: errors.whatIsNew } : {})}
        />
        <TextArea
          label="Why"
          name="why"
          help="If a cost of ours went up, say which one and by how much."
          rows={4}
          maxLength={max}
          {...(errors.why ? { error: errors.why } : {})}
        />
        {errors.form ? (
          <p className={`t-body-sm ${shared.error}`} role="alert">
            {errors.form}
          </p>
        ) : null}
        <div>
          <Button type="submit" variant="primary" loading={busy}>
            Look at the notice
          </Button>
        </div>
      </form>
      {shown ? (
        <ReasonDialog
          open={open}
          onOpenChange={setOpen}
          title="Announce the new Creator Terms?"
          restatement={`${
            shown.creators === 1 ? '1 creator gets' : `${shown.creators} creators get`
          } this by email and on their dashboard, from the next minute on. It can’t be changed or taken back after that.`}
          confirmLabel="Announce"
          toRead
          onConfirm={announce}
        >
          <div className={letters.letter}>
            <p className="t-label">
              <bdi>{shown.subject}</bdi>
            </p>
            <div
              className={`t-body ${letters.outgoing}`}
              role="region"
              aria-label="The notice"
              tabIndex={0}
              dir="auto"
            >
              {shown.body}
            </div>
          </div>
          {shown.doubts.length > 0 ? (
            <div className={letters.doubts}>
              <p className="t-body">Look at these again before you announce it:</p>
              <ul className="t-body-sm">
                {shown.doubts.map((doubt) => (
                  <li key={doubt}>
                    <bdi>{doubt}</bdi>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </ReasonDialog>
      ) : null}
    </>
  );
}

/**
 * Where the terms stand, in words. They take the keyboard when that changes on the page: the form
 * that it was in is gone once a founder has announced them.
 */
export function StandLine({ state, children }: { state: string; children: ReactNode }) {
  const line = useRef<HTMLParagraphElement>(null);
  const before = useRef(state);
  useEffect(() => {
    if (before.current !== state) line.current?.focus();
    before.current = state;
  }, [state]);
  return (
    <p
      ref={line}
      className={`t-body ${shared.said}`}
      role="status"
      tabIndex={-1}
      data-stand={state}
    >
      {children}
    </p>
  );
}
