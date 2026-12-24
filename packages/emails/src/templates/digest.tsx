import type { CompanyIdentity } from '@sp/config';

import { BaseLayout } from '../base-layout';
import { Details, Paragraph, PrimaryButton, Title } from '../parts';

/** What the digest says (`queueDigest` in @sp/db): counts and dates, never what an item is about. */
export interface FounderDigestContent {
  /** Items waiting, all kinds together. */
  open: number;
  kinds: readonly { label: string; count: number }[];
  /** What the rules decide if nobody does: how many items, and when the first is due. */
  next: readonly { label: string; decision: string; count: number; at: Date }[];
  /** What the rules decided since the last digest. */
  decided: readonly { label: string; done: string; count: number }[];
}

export interface FounderDigestEmailProps {
  company: CompanyIdentity;
  origin?: string;
  digest: FounderDigestContent;
  /** The console's queue. */
  queueUrl: string;
}

/** "Mar 4, 09:00 UTC": an email cannot know its reader's time zone, so it names one. */
const utc = (date: Date): string =>
  `${new Intl.DateTimeFormat('en-US', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone: 'UTC',
  }).format(date)} UTC`;

export const digestSubject = ({ open }: Pick<FounderDigestContent, 'open'>): string =>
  open === 0 ? "Queue's clear" : `${open} ${open === 1 ? 'thing' : 'things'} to decide`;

/**
 * The founders' weekly digest (plan 14.2, P36 part 3): how much waits in the queue, by kind, what
 * the rules decide if nobody does and when, what they decided last week, and one button to the
 * queue. It holds no evidence and no names: those stay in the console.
 */
export function FounderDigestEmail({ company, origin, digest, queueUrl }: FounderDigestEmailProps) {
  const [first] = digest.next;
  return (
    <BaseLayout
      company={company}
      {...(origin ? { origin } : {})}
      subject={digestSubject(digest)}
      preheader={
        digest.open === 0
          ? 'Nothing waits for you this week.'
          : first
            ? `The first one decides itself on ${utc(first.at)}.`
            : 'None of it decides itself.'
      }
    >
      <Title>{digestSubject(digest)}</Title>
      {digest.open === 0 ? (
        <Paragraph>Nothing waits for you this week. Go play something.</Paragraph>
      ) : (
        <Details rows={digest.kinds.map(({ label, count }) => ({ label, value: String(count) }))} />
      )}
      {digest.next.length > 0 ? <Paragraph>If nobody decides, the rules do:</Paragraph> : null}
      {digest.next.map(({ label, decision, count, at }) => (
        <Paragraph key={`${label} ${decision}`} secondary>
          {`${label}: ${decision} ${count === 1 ? '' : `for ${count} items, the first `}on ${utc(at)}.`}
        </Paragraph>
      ))}
      {digest.decided.length > 0 ? (
        <Paragraph>Decided by the rules since the last digest:</Paragraph>
      ) : null}
      {digest.decided.map(({ label, done, count }) => (
        <Paragraph key={`${label} ${done}`} secondary>
          {`${label}: ${done}${count === 1 ? '' : `, ${count} times`}.`}
        </Paragraph>
      ))}
      {digest.open > 0 || digest.decided.length > 0 ? (
        <PrimaryButton href={queueUrl}>Open the queue</PrimaryButton>
      ) : null}
      <Paragraph secondary>
        You get this every Monday. Legal and press replies come at once, in an email of their own.
      </Paragraph>
    </BaseLayout>
  );
}
