import { payoutRoutes } from '../../../../../../lib/payouts';

/** Marks one payout as failed (plan 7.3) and tells the streamer; founders only, audited. */
export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await context.params;
  return payoutRoutes().failed(request, id);
}
