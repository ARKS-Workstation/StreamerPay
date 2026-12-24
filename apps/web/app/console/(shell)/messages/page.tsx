import { bankAnswers, listVariants, type Variant } from '@sp/db';
import { StatusChip } from '@sp/ui/components';
import { formatDate } from '@sp/ui/format';
import { CircleCheck, CircleDashed, CircleSlash } from 'lucide-react';
import type { Metadata } from 'next';
import Link from 'next/link';

import { STATUS_LABEL, stepName, stepOrder } from '../../../../chrome/variant-copy';
import styles from '../../../../console-ui/console.module.css';
import variants from '../../../../console-ui/variants.module.css';
import { requireConsoleViewer } from '../../../../lib/console-viewer';
import { webSql } from '../../../../lib/db';
import { readerDateContext } from '../../../../lib/reader';

export const metadata: Metadata = { title: 'Messages · Console · StreamerPay' };

const STATUS_ICON = { draft: CircleDashed, approved: CircleCheck, retired: CircleSlash } as const;
const STATUS_TONE = { draft: 'info', approved: 'success', retired: 'warning' } as const;
const STATUS_ORDER = { approved: 0, draft: 1, retired: 2 } as const;

/** A rate as a whole percent of sends, for the variant's results line. */
const rate = (count: number, sends: number) => `${Math.round((count / sends) * 100)}%`;

/**
 * Messages (plan 14.2): the variant approval queue for now (plan 11.6, design 7.2). Each step
 * lists its approved variants, then its drafts, then the retired ones; a variant opens its review.
 * History per person and reply drafts come with M1b.39.
 */
export default async function MessagesPage() {
  await requireConsoleViewer();
  const [all, bank, dates] = await Promise.all([
    listVariants(webSql()),
    bankAnswers(webSql()),
    readerDateContext(),
  ]);
  const drafts = bank.filter(({ status }) => status === 'draft').length;
  const steps = new Map<string, Variant[]>();
  for (const v of all) steps.set(v.step, [...(steps.get(v.step) ?? []), v]);
  const ordered = [...steps.entries()].sort(
    ([a], [b]) => stepOrder(a) - stepOrder(b) || a.localeCompare(b),
  );
  return (
    <div className={styles.page}>
      <h1 className="t-h2">Messages</h1>
      <p className={`t-body ${styles.muted}`}>
        Each step sends its approved variants in turn, at most three. Open one to see it as a lead
        does, check it, and approve or retire it.
      </p>
      <p className="t-body">
        <Link href="/console/messages/answers">Answer bank</Link>
        {drafts === 0
          ? ''
          : drafts === 1
            ? ': 1 draft to read and approve'
            : `: ${drafts} drafts to read and approve`}
      </p>
      <div className={variants.steps}>
        {ordered.map(([step, list]) => (
          <section key={step} className={styles.section} aria-labelledby={`step-${step}`}>
            <h2 className="t-h3" id={`step-${step}`}>
              {stepName(step)}
            </h2>
            <ul className={variants.variantList} aria-labelledby={`step-${step}`}>
              {[...list]
                .sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || a.slot - b.slot)
                .map((v) => (
                  <li key={v.id} className={variants.variantRow} data-variant={v.id}>
                    <Link href={`/console/messages/${v.id}`} className={variants.variantLink}>
                      <span className={`t-body ${variants.variantSubject}`}>{v.subject}</span>
                      <span className={`t-body-sm ${variants.variantMeta}`}>
                        <span data-when="">
                          {v.status === 'approved' && v.approvedAt
                            ? `Approved ${formatDate(v.approvedAt, dates)}, slot ${v.slot}`
                            : `Written ${formatDate(v.createdAt, dates)}`}
                        </span>
                        {v.sends > 0 ? (
                          <span className="t-mono-sm">
                            {v.sends} sends · {rate(v.fastSignals, v.sends)} fast signals ·{' '}
                            {rate(v.harms, v.sends)} harm
                          </span>
                        ) : null}
                      </span>
                    </Link>
                    <StatusChip
                      tone={STATUS_TONE[v.status]}
                      label={STATUS_LABEL[v.status]}
                      icon={STATUS_ICON[v.status]}
                    />
                  </li>
                ))}
            </ul>
          </section>
        ))}
      </div>
    </div>
  );
}
