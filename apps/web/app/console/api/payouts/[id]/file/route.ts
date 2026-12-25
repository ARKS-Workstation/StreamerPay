import { payoutRoutes } from '../../../../../../lib/payouts';

/** Gives a payout batch’s bank file, once, with the founder’s passkey (plan 7.2); audited. */
export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await context.params;
  return payoutRoutes().file(request, id);
}
