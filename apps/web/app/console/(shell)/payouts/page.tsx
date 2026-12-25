import type { Metadata } from 'next';

import { PayoutsScreen } from './screen';

export const metadata: Metadata = { title: 'Payouts · Console · StreamerPay' };

/** The newest payout batch, and the list of the others (plan 7.2, 14.2). */
export default function PayoutsPage() {
  return <PayoutsScreen />;
}
