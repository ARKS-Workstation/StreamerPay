import { payoutRoutes } from '../../../../../../lib/payouts';

/** Lets a first payout go without 3 different buyers (Creator Terms 14.7); founders only, audited. */
export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await context.params;
  return payoutRoutes().letGo(request, id);
}
