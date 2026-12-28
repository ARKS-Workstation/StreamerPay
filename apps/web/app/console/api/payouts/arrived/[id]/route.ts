import { payoutRoutes } from '../../../../../../lib/payouts';

/** Marks a payout as paid that was marked as failed and did arrive; founders only, audited. */
export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await context.params;
  return payoutRoutes().arrived(request, id);
}
