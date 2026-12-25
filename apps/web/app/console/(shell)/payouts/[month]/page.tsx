import type { Metadata } from 'next';

import { PayoutsScreen } from '../screen';

export const metadata: Metadata = { title: 'Payouts · Console · StreamerPay' };

/** The payout batch of one month: `/console/payouts/2027-02` (plan 7.2). */
export default async function PayoutMonthPage({ params }: { params: Promise<{ month: string }> }) {
  return <PayoutsScreen month={(await params).month} />;
}
