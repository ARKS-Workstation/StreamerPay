import { REFUND_RULES, type CompanyIdentity } from '@sp/config';

import { BaseLayout } from '../base-layout';
import { utc } from '../dates';
import { Capsule, InlineLink, OrderId, Paragraph, PrimaryButton, Subtitle, Title } from '../parts';

/** A request for a refund that a person declined, from our record of it. */
export interface DeclinedRefund {
  /** The order's. */
  id: string;
  /** The game's name. */
  game: string;
  /** Its store picture's address; null when there is none, or none we can show. */
  capsuleUrl: string | null;
  askedAt: Date;
  /** Why, in the words of whoever decided. */
  why: string;
}

export interface RefundDeclinedEmailProps {
  company: CompanyIdentity;
  origin?: string;
  refund: DeclinedRefund;
  libraryUrl: string;
  /** Where the Buyer Terms say who else can help (section 23). */
  rightsUrl: string;
}

export const refundDeclinedSubject = ({ game }: Pick<DeclinedRefund, 'game'>): string =>
  `Your refund request for ${game}`;

/**
 * The answer to a refund request when it is no: why, in a person's own words, and what the buyer can
 * still do (Refund Policy 8.7 and 8.8). In the layout of the receipt (design 10.2).
 */
export function RefundDeclinedEmail({
  company,
  origin,
  refund: { id, game, capsuleUrl, askedAt, why },
  libraryUrl,
  rightsUrl,
}: RefundDeclinedEmailProps) {
  return (
    <BaseLayout
      subject={refundDeclinedSubject({ game })}
      preheader="No money moved, and you keep the game. Here’s why."
      company={company}
      {...(origin ? { origin } : {})}
    >
      {capsuleUrl ? <Capsule src={capsuleUrl} game={game} /> : null}
      <Title>We can’t refund this order.</Title>
      <Paragraph>
        You asked for a refund for {game} on {utc(askedAt)}. A person looked at it and decided
        against it. No money moved, and you keep the game.
      </Paragraph>
      <Subtitle>Why</Subtitle>
      <Paragraph>{why}</Paragraph>
      <Subtitle>If you don’t agree</Subtitle>
      <Paragraph>
        Reply to this email with anything you want to add. A person looks at it again and answers
        within {REFUND_RULES.secondLookDays} days.
      </Paragraph>
      <Paragraph>
        This takes away none of the rights that the law gives you. The{' '}
        <InlineLink href={rightsUrl}>Buyer Terms</InlineLink> say who else can help.
      </Paragraph>
      <OrderId id={id} />
      <PrimaryButton href={libraryUrl}>Go to your library</PrimaryButton>
    </BaseLayout>
  );
}
