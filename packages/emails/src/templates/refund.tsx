import type { CompanyIdentity } from '@sp/config';
import { formatMoney } from '@sp/ui/format';

import { BaseLayout } from '../base-layout';
import { utc } from '../dates';
import { Capsule, Figures, OrderId, Paragraph, PrimaryButton, SmallPrint, Title } from '../parts';

/** What went back to a buyer: amounts from our record of the refund, never worked out here. */
export interface RefundedOrder {
  id: string;
  /** The game's name. */
  game: string;
  /** Its store picture's address; null when there is none, or none we can show. */
  capsuleUrl: string | null;
  paidCents: bigint;
  refundedCents: bigint;
  /** The sales tax in what went back. */
  taxCents: bigint;
  cause:
    | 'asked'
    /** They had paid for the game before. */
    | 'paid_twice'
    /** A card network said that the card was probably stolen. */
    | 'fraud_warning'
    /** They had deleted their account before the payment came. */
    | 'account_deleted'
    /** A founder did it at Stripe. */
    | 'other';
  /** Where the money went: some other way once the card's bank had sent it back (Refund Policy 9.6). */
  to: 'card' | 'another_way';
  /** When it was asked for, or else when it was made or paid some other way. */
  at: Date;
  keepsGame: boolean;
}

export interface RefundEmailProps {
  company: CompanyIdentity;
  origin?: string;
  refund: RefundedOrder;
  libraryUrl: string;
}

export const refundSubject = ({ game }: Pick<RefundedOrder, 'game'>): string =>
  `Your refund for ${game}`;

/** What was refunded and why: all of a payment, unless somebody gave back a part of it by hand. */
function whatHappened({ cause, game, paidCents, refundedCents }: RefundedOrder): string {
  const all = refundedCents >= paidCents;
  const refunded = formatMoney(refundedCents);
  switch (cause) {
    case 'fraud_warning':
      return `A card network told us that this payment for ${game} was probably made with a stolen card, so we refunded it.`;
    case 'paid_twice':
      return `You had already paid for ${game}, so we refunded ${all ? 'the later payment in full' : `${refunded} of the later payment`}.`;
    case 'account_deleted':
      return `Your payment for ${game} came after you had deleted your account, so we refunded it${all ? ' in full' : ''}.`;
    default:
      return all
        ? `We refunded your order for ${game} in full.`
        : `We refunded ${refunded} of the ${formatMoney(paidCents)} that you paid for ${game}.`;
  }
}

/** What became of the game, and what somebody can do whose own payment looked like a thief's. */
function whatNow({ cause, keepsGame }: RefundedOrder): string[] {
  const theirs = 'If it was your own payment, reply to this email.';
  if (keepsGame) {
    const stays = 'You keep the game. It’s in your library.';
    return cause === 'fraud_warning' ? [stays, theirs] : [stays];
  }
  const gone = 'The game has left your library.';
  if (cause === 'fraud_warning') return [gone, `${theirs} You can also buy the game again.`];
  // The other payment went back as well, and its own email said this. Or it was never in one.
  return cause === 'paid_twice' || cause === 'account_deleted' ? [] : [gone];
}

/** How the money gets to them, by where it went. */
const ON_ITS_WAY: Readonly<
  Record<RefundedOrder['to'], { preheader: string; title: string; how: string }>
> = {
  card: {
    preheader: 'goes back to the card you paid with.',
    title: 'Your refund is on its way.',
    how: 'The money goes back to the card it came from. Banks usually take 5 to 10 days to show it.',
  },
  another_way: {
    preheader: 'goes back to you another way than to your card.',
    title: 'We paid you back another way.',
    how: 'Your card’s bank could not accept the money, so we sent it the way we agreed on with you. If it does not arrive, reply to this email.',
  },
};

/**
 * Refund confirmation, in the layout of the receipt (design 10.2): what goes back to the buyer, how and
 * why, the order's ID, and what became of the game (Refund Policy 9.7, 11 and 13; Withdrawal Wording
 * 6.3).
 */
export function RefundEmail({ company, origin, refund, libraryUrl }: RefundEmailProps) {
  const { id, game, capsuleUrl, paidCents, refundedCents, taxCents, cause, to, at } = refund;
  const { preheader, title, how } = ON_ITS_WAY[to];
  return (
    <BaseLayout
      subject={refundSubject(refund)}
      preheader={`${formatMoney(refundedCents)} ${preheader}`}
      company={company}
      {...(origin ? { origin } : {})}
    >
      {capsuleUrl ? <Capsule src={capsuleUrl} game={game} /> : null}
      <Title>{title}</Title>
      <Paragraph>{`${whatHappened(refund)} ${how}`}</Paragraph>
      {whatNow(refund).map((words) => (
        <Paragraph key={words}>{words}</Paragraph>
      ))}
      <Figures
        rows={[
          { label: 'Game', value: game },
          { label: 'Paid', value: formatMoney(paidCents) },
          { label: 'Refunded', value: formatMoney(refundedCents), total: true },
          ...(taxCents > 0n ? [{ label: 'Tax, included', value: formatMoney(taxCents) }] : []),
        ]}
      />
      <SmallPrint>
        {cause === 'asked' && to === 'card' ? 'You asked for it on' : 'Refunded on'} {utc(at)}
      </SmallPrint>
      <OrderId id={id} />
      {refund.cause === 'account_deleted' ? null : (
        <PrimaryButton href={libraryUrl}>Go to your library</PrimaryButton>
      )}
    </BaseLayout>
  );
}
