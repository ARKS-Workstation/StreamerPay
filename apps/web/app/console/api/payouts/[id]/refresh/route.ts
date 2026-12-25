import { payoutRoutes } from '../../../../../../lib/payouts';

/** Works a drafted payout batch out again (plan 7.2); founders only, audited. */
export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await context.params;
  return payoutRoutes().refresh(request, id);
}
