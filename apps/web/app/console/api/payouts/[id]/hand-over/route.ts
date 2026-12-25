import { payoutRoutes } from '../../../../../../lib/payouts';

/** Has a payout batch’s bank file made again (plan 7.2 step 3); founders only, audited. */
export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await context.params;
  return payoutRoutes().handOver(request, id);
}
