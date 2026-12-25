import { payoutRoutes } from '../../../../../../lib/payouts';

/** Marks transfers of a payout batch as made, with the founder’s passkey (7.2 step 5); audited. */
export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await context.params;
  return payoutRoutes().paid(request, id);
}
