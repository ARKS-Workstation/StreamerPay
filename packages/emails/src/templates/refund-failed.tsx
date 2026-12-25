import type { CompanyIdentity } from '@sp/config';
import { formatMoney } from '@sp/ui/format';

import { BaseLayout } from '../base-layout';
import { Capsule, Figures, OrderId, Paragraph, PrimaryButton, Title } from '../parts';
import type { RefundedOrder } from './refund';

export interface RefundFailedEmailProps {
  company: CompanyIdentity;
  origin?: string;
  refund: Omit<RefundedOrder, 'at' | 'taxCents' | 'to'>;
  libraryUrl: string;
}

export const refundFailedSubject = ({ game }: Pick<RefundedOrder, 'game'>): string =>
  `Your bank sent your refund for ${game} back`;

/**
 * The buyer's bank could not accept their refund (Refund Policy 9.6): where the money is, that they
 * have the game, and that they answer this email to get their money some other way.
 */
export function RefundFailedEmail({ company, origin, refund, libraryUrl }: RefundFailedEmailProps) {
  const { id, game, capsuleUrl, paidCents, refundedCents, cause, keepsGame } = refund;
  const amount = formatMoney(refundedCents);
  return (
    <BaseLayout
      subject={refundFailedSubject(refund)}
      preheader={`The ${amount} is with us again. Reply, and we find another way to pay you back.`}
      company={company}
      {...(origin ? { origin } : {})}
    >
      {capsuleUrl ? <Capsule src={capsuleUrl} game={game} /> : null}
      <Title>Your bank sent your refund back.</Title>
      <Paragraph>
        We refunded {amount} for {game}, and your bank could not accept it. That can happen when a
        card or an account is closed. The money is with us again.
      </Paragraph>
      <Paragraph>
        Reply to this email, and we will agree with you on another way to pay you back.
      </Paragraph>
      {keepsGame ? (
        <Paragraph>
          {cause === 'paid_twice' ? 'You keep the game.' : 'Until then you have the game.'} It’s in
          your library.
        </Paragraph>
      ) : null}
      <Figures
        rows={[
          { label: 'Game', value: game },
          { label: 'Paid', value: formatMoney(paidCents) },
          { label: 'Refund sent back', value: amount, total: true },
        ]}
      />
      <OrderId id={id} />
      {cause === 'account_deleted' ? null : (
        <PrimaryButton href={libraryUrl}>Go to your library</PrimaryButton>
      )}
    </BaseLayout>
  );
}
