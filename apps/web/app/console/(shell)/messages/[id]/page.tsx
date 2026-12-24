import { terms } from '@sp/config';
import { getVariant, listVariants } from '@sp/db';
import { slotsIn } from '@sp/emails';
import { StatusChip, Tabs } from '@sp/ui/components';
import { formatDate } from '@sp/ui/format';
import { CircleAlert, CircleCheck, CircleDashed, CircleSlash } from 'lucide-react';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';

import {
  describeProblem,
  FULL_REASON,
  STATUS_LABEL,
  stepName,
} from '../../../../../chrome/variant-copy';
import styles from '../../../../../console-ui/console.module.css';
import { EmailFrame } from '../../../../../console-ui/email-frame';
import { VariantEditor, VariantFooter } from '../../../../../console-ui/variant-actions';
import variants from '../../../../../console-ui/variants.module.css';
import { requireConsoleViewer } from '../../../../../lib/console-viewer';
import { webSql } from '../../../../../lib/db';
import { webPublicOrigin } from '../../../../../lib/env';
import { readerDateContext } from '../../../../../lib/reader';
import { previewValues, variantProblems } from '../../../../../lib/variants';

export const metadata: Metadata = { title: 'Variant review · Console · StreamerPay' };

const STATUS_ICON = { draft: CircleDashed, approved: CircleCheck, retired: CircleSlash } as const;
const STATUS_TONE = { draft: 'info', approved: 'success', retired: 'warning' } as const;

/**
 * Variant review (design 7.2, plan 11.6): the email as a lead gets it, in a 600px and a 375px
 * frame, light and dark; its slots with the values they fill with; the draft validator's result;
 * Approve and Retire in the fixed footer.
 */
export default async function VariantReviewPage({ params }: { params: Promise<{ id: string }> }) {
  await requireConsoleViewer();
  const { id } = await params;
  const sql = webSql();
  const variant = await getVariant(sql, id);
  if (!variant) notFound();
  const [all, dates] = await Promise.all([listVariants(sql), readerDateContext()]);
  const origin = webPublicOrigin();
  const problems = variantProblems(variant, origin);
  const approvedInStep = all.filter((v) => v.step === variant.step && v.status === 'approved');
  const values = previewValues();
  const slots = slotsIn(`${variant.subject}\n${variant.preheader ?? ''}\n${variant.body}`);
  const firstProblem = problems[0];
  const approveBlockedBy =
    approvedInStep.length >= terms.max_variants_per_step
      ? FULL_REASON
      : firstProblem
        ? `Fix what the check found first. ${describeProblem(firstProblem)}.`
        : null;
  const frames = (scheme: 'light' | 'dark') => (
    <div className={variants.frames}>
      {([600, 375] as const).map((width) => (
        <figure key={width} className={variants.frame}>
          <EmailFrame
            src={`/console/preview/variants/${variant.id}?scheme=${scheme}`}
            width={width}
            title={`The email at ${width}px, ${scheme}`}
          />
          <figcaption className={`t-body-sm ${styles.muted}`}>
            {width}px, {scheme}
          </figcaption>
        </figure>
      ))}
    </div>
  );
  const describe = `${stepName(variant.step)}: “${variant.subject}”.`;

  return (
    <div className={`${styles.page} ${variants.wide}`} data-variant-review={variant.status}>
      <p className="t-body-sm">
        <Link href="/console/messages" className="sp-tap">
          Messages
        </Link>{' '}
        / {stepName(variant.step)}
      </p>
      <div className={styles.section}>
        <h1 className="t-h2">{variant.subject}</h1>
        <p className={`t-body-sm ${variants.variantMeta}`}>
          <StatusChip
            tone={STATUS_TONE[variant.status]}
            label={STATUS_LABEL[variant.status]}
            icon={STATUS_ICON[variant.status]}
          />
          <span data-when="">
            {variant.approvedAt
              ? `Approved ${formatDate(variant.approvedAt, dates)}, slot ${variant.slot}, signed ${variant.signature ?? ''}`
              : `Written ${formatDate(variant.createdAt, dates)}`}
          </span>
          {variant.sends > 0 ? (
            <span className="t-mono-sm">
              {variant.sends} sends · {Math.round((variant.fastSignals / variant.sends) * 100)}%
              fast signals · {Math.round((variant.harms / variant.sends) * 100)}% harm
            </span>
          ) : null}
        </p>
        <div>
          <VariantEditor
            id={variant.id}
            status={variant.status}
            wording={{
              subject: variant.subject,
              preheader: variant.preheader ?? '',
              body: variant.body,
            }}
          />
        </div>
      </div>
      <div className={variants.review}>
        <section aria-label="Preview">
          <Tabs
            label="Theme"
            items={[
              { value: 'light', label: 'Light', content: frames('light') },
              { value: 'dark', label: 'Dark', content: frames('dark') },
            ]}
          />
        </section>
        <div className={variants.side}>
          <section className={styles.section} aria-labelledby="check">
            <h2 className="t-h4" id="check">
              The check
            </h2>
            {problems.length === 0 ? (
              <p className={`t-body ${variants.variantMeta}`}>
                <StatusChip tone="success" label="Passes" icon={CircleCheck} />
                Every figure is a slot and every link is ours.
              </p>
            ) : (
              <>
                <StatusChip
                  tone="danger"
                  label={problems.length === 1 ? '1 problem' : `${problems.length} problems`}
                  icon={CircleAlert}
                />
                <ul className={`t-body-sm ${variants.problems}`}>
                  {problems.map((problem, i) => (
                    <li key={i}>{describeProblem(problem)}</li>
                  ))}
                </ul>
              </>
            )}
          </section>
          <section className={styles.section} aria-labelledby="slots">
            <h2 className="t-h4" id="slots">
              Slots
            </h2>
            {slots.length === 0 ? (
              <p className={`t-body-sm ${styles.muted}`}>None.</p>
            ) : (
              <table className={`t-body-sm ${variants.slotTable}`}>
                <caption className="sp-visually-hidden">
                  Slots and the values they fill with
                </caption>
                <thead className="sp-visually-hidden">
                  <tr>
                    <th scope="col">Slot</th>
                    <th scope="col">Fills with</th>
                  </tr>
                </thead>
                <tbody>
                  {slots.map((slot) => (
                    <tr key={slot}>
                      <th scope="row" className="t-mono-sm">{`{{${slot}}}`}</th>
                      <td>{values[slot] ?? 'No value'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            <p className={`t-body-sm ${styles.muted}`}>
              Figures come from the terms in force. The form date is an example; each lead gets
              their own.
            </p>
          </section>
        </div>
      </div>
      <VariantFooter
        id={variant.id}
        status={variant.status}
        approveBlockedBy={approveBlockedBy}
        signature={variant.signature}
        describe={describe}
      />
    </div>
  );
}
