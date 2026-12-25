import { ButtonLink } from '@sp/ui/components';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';

import { LeadOn } from '../../../../../chrome/lead-on';
import { Checkout } from '../../../../../checkout-ui/checkout';
import styles from '../../../../../checkout-ui/checkout.module.css';
import { paymentPage } from '../../../../../lib/checkout';
import { privatePageMetadata } from '../../../../../lib/metadata';
import { soldGame } from '../../../../../lib/store';

export const metadata: Metadata = {
  ...privatePageMetadata('Going to the payment page'),
  referrer: 'same-origin',
};

/**
 * Where "Continue to payment" lands (plan 6.1 step 5): our own page, which moves straight on to
 * Stripe's page for the buyer's open order. Opened again, it leads to the same one, and to a page of
 * ours once there is nothing to pay there.
 */
export default async function ToPaymentPage({ params }: { params: Promise<{ slug: string }> }) {
  const sold = await soldGame((await params).slug);
  if (!sold) notFound();
  const { game } = sold;
  const from = await headers();
  const next = await paymentPage(from, game.slug);
  if ('ours' in next) redirect(next.ours);
  return (
    <Checkout game={game} toPay={null}>
      <LeadOn to={next.stripe} nonce={from.get('x-nonce')} />
      <section className={styles.step} aria-labelledby="checkout-title" data-checkout-step="go">
        <h1 id="checkout-title" className="t-h2">
          Taking you to the payment page
        </h1>
        <p className={`t-body ${styles.quiet}`}>
          Stripe takes the payment for us. You see the tax and the total there before you pay.
        </p>
        <div className={styles.actions}>
          <ButtonLink variant="primary" size="lg" href={next.stripe}>
            Continue to payment
          </ButtonLink>
        </div>
      </section>
    </Checkout>
  );
}
