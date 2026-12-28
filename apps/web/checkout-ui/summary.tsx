'use client';

import { Banner, Button, Checkbox, Radio, RadioGroup } from '@sp/ui/components';
import { useEffect, useRef, useState, type FormEvent } from 'react';

import type { EarlierTry, Seen, SummaryTexts } from '../lib/checkout';
import type { LegalPlace } from '../lib/legal-document';
import styles from './checkout.module.css';
import { LIVES, type Lives, type MissingAnswer } from './problems';
import { TheirEmail, UseAnotherEmail, type SignedIn } from '../sign-in-ui/signed-in';

const LABEL: Record<Lives, string> = {
  eu_uk: 'In the EU or the UK',
  elsewhere: 'Somewhere else',
};

const link = ({ title, path }: LegalPlace) => <a href={path}>{title}</a>;

/**
 * The last step before the payment (plan 6.1 step 4, design 7.2): whom the receipt goes to, where
 * they live, and, in the EU and the UK, the box that asks for the download at once. The box is never
 * ticked for anybody. What it says, the button and the words under it are those of our Withdrawal
 * Wording. A plain form: the server checks every answer again.
 */
export function Summary({
  step,
  at,
  action,
  seen,
  texts,
  lives,
  missing,
  notice,
}: {
  /** "Step 3 of 3". */
  step: string;
  at: SignedIn;
  /** Where the form is posted. */
  action: string;
  seen: Seen;
  texts: SummaryTexts;
} & Pick<EarlierTry, 'lives' | 'missing' | 'notice'>) {
  const [buyerTerms, refundPolicy, gameLicence] = texts.agreed;
  const [problem, setProblem] = useState(missing);
  const [busy, setBusy] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const said = useRef<HTMLDivElement>(null);

  const goTo = (answer: MissingAnswer) =>
    form.current?.querySelector<HTMLInputElement>(`[name="${answer}"]`)?.focus();

  // What went wrong is the first thing to read, and a missing answer the first thing to give.
  useEffect(() => {
    if (missing) goTo(missing);
    else said.current?.focus();
  }, [missing]);

  // Back from the payment page, a browser may show this page as it was left: waiting.
  useEffect(() => {
    const again = () => setBusy(false);
    window.addEventListener('pageshow', again);
    return () => window.removeEventListener('pageshow', again);
  }, []);

  const goOn = (event: FormEvent<HTMLFormElement>) => {
    const answers = new FormData(event.currentTarget);
    const inEuUk = answers.get('lives') === LIVES[0];
    const now = !answers.get('lives')
      ? 'lives'
      : inEuUk && !answers.get('consent')
        ? 'consent'
        : null;
    setProblem(now);
    if (now) goTo(now);
    if (now || busy) event.preventDefault();
    else setBusy(true);
  };

  return (
    <section className={styles.step} aria-labelledby="checkout-title" data-checkout-step="summary">
      <p className={`t-eyebrow ${styles.quiet}`}>{step}</p>
      <h1 id="checkout-title" className="t-h2">
        Check your order
      </h1>
      {notice ? (
        <div ref={said} tabIndex={-1} className={styles.notice} data-checkout-notice="">
          <Banner inColumn level="danger" message={notice} />
        </div>
      ) : null}
      <div className={styles.receipt}>
        <p className={`t-body ${styles.quiet}`}>
          Your receipt goes to <TheirEmail email={at.email} />.
        </p>
        <UseAnotherEmail page={at.page} />
      </div>
      <form
        ref={form}
        method="post"
        action={action}
        className={styles.form}
        onSubmit={goOn}
        noValidate
      >
        <input type="hidden" name="price" value={seen.price} />
        <input type="hidden" name="code" value={seen.code} />
        <input type="hidden" name="texts" value={seen.texts} />
        <RadioGroup
          legend="Where do you live?"
          note="The law gives buyers in the EU and the UK a right to withdraw."
          error={problem === 'lives' ? 'Choose one to continue.' : undefined}
        >
          {LIVES.map((one) => (
            <Radio
              key={one}
              name="lives"
              value={one}
              label={LABEL[one]}
              defaultChecked={one === lives}
              onChange={() => setProblem(null)}
            />
          ))}
        </RadioGroup>
        <div className={styles.consent} data-consent="">
          <Checkbox
            name="consent"
            value="on"
            // Empty each time the page is opened, whatever a browser remembers.
            autoComplete="off"
            label={texts.box}
            note={
              <>
                {texts.refund} <a href={texts.rights}>Your right to withdraw</a>
                {problem === 'consent' ? null : <span className={styles.tick}>{texts.tick}</span>}
              </>
            }
            error={problem === 'consent' ? texts.tick : undefined}
            onChange={() => setProblem(null)}
          />
        </div>
        <div className={styles.goOn}>
          <p className="t-body-sm">
            By continuing you agree to the {link(buyerTerms)}, the {link(refundPolicy)} and the{' '}
            {link(gameLicence)}.
            {texts.drafts ? ' They are drafts: a lawyer hasn’t approved them yet.' : null}
          </p>
          <Button type="submit" variant="primary" size="lg" loading={busy}>
            {texts.button}
          </Button>
          <p className={`t-body-sm ${styles.quiet}`}>{texts.next}</p>
        </div>
      </form>
    </section>
  );
}
