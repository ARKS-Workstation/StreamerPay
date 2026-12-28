import { getDispute } from '@sp/db';
import { Banner } from '@sp/ui/components';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { Fragment } from 'react';

import styles from '../../../../../console-ui/console.module.css';
import { DisputeChip } from '../../../../../console-ui/disputes';
import own from '../../../../../console-ui/disputes.module.css';
import { LongText } from '../../../../../console-ui/long-text';
import evidence from '../../../../../console-ui/queue.module.css';
import { requireConsoleViewer } from '../../../../../lib/console-viewer';
import { webSql } from '../../../../../lib/db';
import { DISPUTES_PATH, disputeView } from '../../../../../lib/disputes';
import { readerDateContext } from '../../../../../lib/reader';

export const metadata: Metadata = { title: 'Dispute · Console · StreamerPay' };

/** One disputed payment (plan 6.7, 14.2): how it stands, what we answered with, and what it costs us. */
export default async function DisputePage({ params }: { params: Promise<{ id: string }> }) {
  await requireConsoleViewer();
  const { id } = await params;
  const [dispute, dates] = await Promise.all([getDispute(webSql(), id), readerDateContext()]);
  if (!dispute) notFound();
  const { amount, standing, yours, effect, facts, answers, fees } = disputeView(
    dispute,
    dates,
    new Date(),
  );
  return (
    <div className={styles.page}>
      <p className="t-body-sm">
        <Link href={DISPUTES_PATH} className="sp-tap">
          Disputes
        </Link>
      </p>
      <div className={styles.section}>
        <div className={own.heading}>
          <h1 className="t-h2">Dispute of {amount}</h1>
          <DisputeChip standing={standing} />
        </div>
        {yours ? <Banner inColumn level="danger" message={yours} dismissible={false} /> : null}
        <p className="t-body">{effect}</p>
      </div>
      <dl className={`t-body ${styles.facts}`}>
        {facts.map(({ label, value, code }) => (
          <Fragment key={label}>
            <dt>{label}</dt>
            <dd>{code ? <code className="t-mono-sm">{value}</code> : value}</dd>
          </Fragment>
        ))}
      </dl>
      <section className={styles.section} aria-labelledby="answers">
        <h2 className="t-h3" id="answers">
          What we answered
        </h2>
        {answers.length === 0 ? (
          <p className={`t-body ${styles.muted}`}>
            {standing === 'answering'
              ? 'Our answer goes out within minutes.'
              : 'We have not answered this one.'}
          </p>
        ) : null}
        {answers.map(({ id: key, stage, says, sent, parts }) => (
          <div key={key} className={own.answer}>
            <h3 className="t-h4">{stage}</h3>
            <p className="t-body">
              {says} {sent}
            </p>
            {parts.length > 0 ? (
              <div className={evidence.evidence}>
                {parts.map(({ heading, text }) => (
                  <details key={heading} className={evidence.section} open>
                    <summary>
                      <h4 className="t-label">{heading}</h4>
                    </summary>
                    <LongText label={heading} className={evidence.text} role="group">
                      {text}
                    </LongText>
                  </details>
                ))}
              </div>
            ) : null}
          </div>
        ))}
      </section>
      <section className={styles.section} aria-labelledby="fees">
        <h2 className="t-h3" id="fees">
          What Stripe takes for it
        </h2>
        {fees.length > 0 ? (
          <dl className={`t-body ${styles.facts}`}>
            {fees.map(({ label, amount: cents }) => (
              <Fragment key={label}>
                <dt>{label}</dt>
                <dd className="t-mono">{cents}</dd>
              </Fragment>
            ))}
          </dl>
        ) : (
          <p className={`t-body ${styles.muted}`}>Nothing so far.</p>
        )}
        <p className={`t-body-sm ${styles.muted}`}>
          The company pays this. No streamer does.{' '}
          <Link href={`/console/audit-log?q=${id}`} className="sp-tap">
            See it in the audit log
          </Link>
        </p>
      </section>
    </div>
  );
}
