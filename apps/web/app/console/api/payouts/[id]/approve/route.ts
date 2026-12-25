import { payoutRoutes } from '../../../../../../lib/payouts';

/** Approves a payout batch, with the founder’s passkey (plan 7.2 step 2); audited. */
export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await context.params;
  return payoutRoutes().approve(request, id);
}
