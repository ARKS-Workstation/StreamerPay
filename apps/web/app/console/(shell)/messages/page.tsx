import { bankAnswers, listVariants, waitingAnswers, type Variant } from '@sp/db';
import { StatusChip } from '@sp/ui/components';
import { formatDate } from '@sp/ui/format';
import { CircleCheck, CircleDashed, CircleSlash } from 'lucide-react';
import type { Metadata } from 'next';
import Link from 'next/link';

import { topicName } from '../../../../chrome/answer-copy';
import { DRAFT_STATE } from '../../../../chrome/person-copy';
import { policyLine } from '../../../../chrome/news-copy';
import { standLine } from '../../../../chrome/terms-copy';
import { STATUS_LABEL, stepName, stepOrder, variantResults } from '../../../../chrome/variant-copy';
import styles from '../../../../console-ui/console.module.css';
import { PersonFinder } from '../../../../console-ui/person-finder';
import variants from '../../../../console-ui/variants.module.css';
import { requireConsoleViewer } from '../../../../lib/console-viewer';
import { webSql } from '../../../../lib/db';
import { consoleMoment } from '../../../../lib/leads';
import { readerDateContext } from '../../../../lib/reader';
import { policyNews } from '../../../../lib/account-news';
import { termsNews } from '../../../../lib/terms-notice';

export const metadata: Metadata = { title: 'Messages · Console · StreamerPay' };

const STATUS_ICON = { draft: CircleDashed, approved: CircleCheck, retired: CircleSlash } as const;
const STATUS_TONE = { draft: 'info', approved: 'success', retired: 'warning' } as const;
const STATUS_ORDER = { approved: 0, draft: 1, retired: 2 } as const;

/** Questions listed here; the queue has the rest. */
const QUESTIONS = 20;

/** The questions that wait for a founder's answer (plan 11.3, P22), in the order of the queue. */
function Questions({
  waiting: { questions, total },
  when,
}: {
  waiting: Awaited<ReturnType<typeof waitingAnswers>>;
  when: (at: Date) => string;
}) {
  return (
    <section className={styles.section} aria-labelledby="questions">
      <h2 className="t-h3" id="questions">
        Questions to answer
      </h2>
      {questions.length === 0 ? (
        <p className={`t-body ${styles.muted}`}>Nobody is waiting for an answer.</p>
      ) : (
        <ul className={variants.variantList} aria-labelledby="questions">
          {questions.map((question) => (
            <li key={question.itemId} className={variants.variantRow} data-question="">
              <Link href={`/console/queue/${question.itemId}`} className={variants.variantLink}>
                <span className={`t-body ${variants.variantSubject}`}>
                  <bdi>{question.from}</bdi>
                </span>
                <span className={`t-body-sm ${variants.variantMeta}`}>
                  {question.topics.length > 0 ? (
                    <span>{question.topics.map(topicName).join(', ')}</span>
                  ) : null}
                  <span data-when="">{when(question.at)}</span>
                </span>
              </Link>
              <span className="t-body-sm">{DRAFT_STATE[question.draft]}</span>
            </li>
          ))}
        </ul>
      )}
      {total > questions.length ? (
        <p className="t-body">
          <Link href="/console/queue">All {total} are in the queue</Link>
        </p>
      ) : null}
    </section>
  );
}

/**
 * Messages (plan 14.2): what went between us and one person, the questions that wait for a
 * founder's answer, what we tell every creator, and the variant approval queue (11.6, design 7.2).
 * Each step lists its approved variants, then its drafts, then the retired ones; a variant opens
 * its review.
 */
export default async function MessagesPage() {
  await requireConsoleViewer();
  const sql = webSql();
  const [all, bank, waiting, terms, policy, dates] = await Promise.all([
    listVariants(sql),
    bankAnswers(sql),
    waitingAnswers(sql, QUESTIONS),
    termsNews(sql, new Date()),
    policyNews(sql, new Date()),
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
      <section className={styles.section} aria-labelledby="people">
        <h2 className="t-h3" id="people">
          What went between us and somebody
        </h2>
        <PersonFinder />
      </section>
      <Questions waiting={waiting} when={consoleMoment(dates)} />
      <section className={styles.section} aria-labelledby="ours">
        <h2 className="t-h3" id="ours">
          What we say
        </h2>
        <p className="t-body">
          <Link href="/console/messages/answers">Answer bank</Link>
          {drafts === 0
            ? ''
            : drafts === 1
              ? ': 1 draft to read and approve'
              : `: ${drafts} drafts to read and approve`}
        </p>
        <p className="t-body" data-terms={terms.stand.state}>
          <Link href="/console/messages/terms">New Creator Terms</Link>: {standLine(terms.stand)}
        </p>
        <p className="t-body" data-terms={policy.stand.state}>
          <Link href="/console/messages/terms/privacy">New Privacy Policy</Link>:{' '}
          {policyLine(policy.stand)}
        </p>
        <p className="t-body">
          <Link href="/console/messages/terms/transfer" className="sp-tap">
            A game moves to another company
          </Link>
        </p>
        <p className={`t-body ${styles.muted}`}>
          Each email below sends its approved variants in turn, at most three. Open one to see it as
          it arrives, check it, and approve or retire it.
        </p>
      </section>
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
                          <span className="t-mono-sm">{variantResults(v)}</span>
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
