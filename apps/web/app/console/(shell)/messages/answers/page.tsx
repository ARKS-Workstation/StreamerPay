import { bankAnswers, type BankAnswer } from '@sp/db';
import { slotKeys, termSlotValues } from '@sp/emails';
import { Button, StatusChip } from '@sp/ui/components';
import { formatDate, type DateContext } from '@sp/ui/format';
import { CircleAlert, CircleCheck, CircleDashed, CircleSlash } from 'lucide-react';
import type { Metadata } from 'next';
import Link from 'next/link';

import { TOPIC_LABEL } from '../../../../../chrome/answer-copy';
import { describeFinding } from '../../../../../chrome/letter-copy';
import { STATUS_LABEL } from '../../../../../chrome/variant-copy';
import {
  AnswerActions,
  AnswerEditor,
  AnswerHeading,
  BankFrame,
} from '../../../../../console-ui/answers';
import styles from '../../../../../console-ui/answers.module.css';
import shared from '../../../../../console-ui/console.module.css';
import { answerParts, answerProblems, bankByTopic } from '../../../../../lib/answers';
import { requireConsoleViewer } from '../../../../../lib/console-viewer';
import { webSql } from '../../../../../lib/db';
import { readerDateContext } from '../../../../../lib/reader';

export const metadata: Metadata = { title: 'Answer bank · Console · StreamerPay' };

const STATUS_ICON = { draft: CircleDashed, approved: CircleCheck, retired: CircleSlash } as const;
const STATUS_TONE = { draft: 'info', approved: 'success', retired: 'warning' } as const;

const Status = ({ status }: Pick<BankAnswer, 'status'>) => (
  <StatusChip tone={STATUS_TONE[status]} label={STATUS_LABEL[status]} icon={STATUS_ICON[status]} />
);

/** An answer as it reads with the terms in force; what they fill in is marked. */
function AnswerText({ answer }: { answer: string }) {
  return (
    <div className={`t-body ${styles.text}`}>
      {answerParts(answer).map((part, i) =>
        'text' in part ? (
          part.text
        ) : part.value === null ? (
          <code key={i} className="t-mono-sm">{`{{${part.slot}}}`}</code>
        ) : (
          <span key={i} className={styles.slot}>
            {part.value}
          </span>
        ),
      )}
    </div>
  );
}

const history = ({ approvedAt, approvedBy, createdAt }: BankAnswer, dates: DateContext) =>
  approvedAt
    ? `Approved ${formatDate(approvedAt, dates)} by ${approvedBy ?? 'a former founder'}`
    : `Written ${formatDate(createdAt, dates)}`;

/**
 * The answer bank (plan 11.3, P22; in Messages, 14.2): what the model may draft an answer to a
 * question from. Founders write and approve every entry; the model reads the approved ones only,
 * and what it makes of them waits in the queue for a founder to send.
 */
export default async function AnswerBankPage() {
  await requireConsoleViewer();
  const [all, dates] = await Promise.all([bankAnswers(webSql()), readerDateContext()]);
  const { topics, retired } = bankByTopic(all);
  const count = (status: BankAnswer['status']) => all.filter((a) => a.status === status).length;
  const values = termSlotValues();
  return (
    <div className={shared.page}>
      <p className="t-body-sm">
        <Link href="/console/messages">Messages</Link> / Answer bank
      </p>
      <BankFrame>
        <div className={styles.intro}>
          <h1 className="t-h2">Answer bank</h1>
          <p className={`t-body ${shared.muted}`}>
            When someone asks us a question, Claude drafts an answer from the approved ones here. A
            founder reads it in the queue, changes it and sends it. Nothing goes out by itself.
          </p>
          <p className="t-body" data-bank-count="">
            {count('approved')} approved, {count('draft')}{' '}
            {count('draft') === 1 ? 'draft' : 'drafts'}.
          </p>
          <AnswerEditor
            target={{}}
            title="New answer"
            trigger={<Button variant="secondary">New answer</Button>}
          />
        </div>
        <details className={styles.more}>
          <summary>
            <h2 className="t-label">Slots you can use</h2>
          </summary>
          <table className={`t-body-sm ${styles.slots}`}>
            <thead className="sp-visually-hidden">
              <tr>
                <th scope="col">Slot</th>
                <th scope="col">Fills with</th>
              </tr>
            </thead>
            <tbody>
              {slotKeys().map((slot) => (
                <tr key={slot}>
                  <th scope="row" className="t-mono-sm">{`{{${slot}}}`}</th>
                  <td>{values[slot] ?? 'Depends on who asks'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
        {topics.map(({ topic, answers }) => (
          <section key={topic} className={shared.section} aria-labelledby={`topic-${topic}`}>
            <h2 className="t-h3" id={`topic-${topic}`}>
              {TOPIC_LABEL[topic]}
            </h2>
            <ul className={styles.list} aria-labelledby={`topic-${topic}`}>
              {answers.map((entry) => {
                const problems = answerProblems(entry);
                const replaces = answers.some(({ id }) => id === entry.replaces);
                return (
                  <li
                    key={entry.id}
                    className={styles.entry}
                    data-answer={entry.id}
                    data-status={entry.status}
                  >
                    <div className={styles.head}>
                      <AnswerHeading id={entry.id}>{entry.question}</AnswerHeading>
                      <Status status={entry.status} />
                    </div>
                    {replaces ? (
                      <p className="t-body-sm">New wording for the answer above.</p>
                    ) : null}
                    <AnswerText answer={entry.answer} />
                    {problems.length > 0 ? (
                      <div className={`t-body-sm ${styles.problems}`}>
                        <StatusChip
                          tone="danger"
                          label={
                            problems.length === 1 ? '1 problem' : `${problems.length} problems`
                          }
                          icon={CircleAlert}
                        />
                        <ul>
                          {problems.map((problem, i) => (
                            <li key={i}>{describeFinding(problem)}</li>
                          ))}
                        </ul>
                      </div>
                    ) : null}
                    <p className={`t-body-sm ${shared.muted}`} data-when="">
                      {history(entry, dates)}
                    </p>
                    {entry.status === 'retired' ? null : (
                      <AnswerActions
                        id={entry.id}
                        status={entry.status}
                        wording={{
                          topic: entry.topic,
                          question: entry.question,
                          answer: entry.answer,
                        }}
                        replaces={replaces}
                        reworded={answers.some((other) => other.replaces === entry.id)}
                        approveBlockedBy={
                          problems.length > 0 ? 'Fix what the check found first.' : null
                        }
                      />
                    )}
                  </li>
                );
              })}
            </ul>
          </section>
        ))}
        {retired.length > 0 ? (
          <details className={styles.more}>
            <summary>
              <h2 className="t-label">Retired ({retired.length})</h2>
            </summary>
            <ul className={styles.list} aria-label="Retired answers">
              {retired.map((entry) => (
                <li key={entry.id} className={styles.entry} data-status={entry.status}>
                  <div className={styles.head}>
                    <h3 className="t-label">{entry.question}</h3>
                    <Status status={entry.status} />
                  </div>
                  <AnswerText answer={entry.answer} />
                  <p className={`t-body-sm ${shared.muted}`} data-when="">
                    {history(entry, dates)}
                  </p>
                </li>
              ))}
            </ul>
          </details>
        ) : null}
      </BankFrame>
    </div>
  );
}
