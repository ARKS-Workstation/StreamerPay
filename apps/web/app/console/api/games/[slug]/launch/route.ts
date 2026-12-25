import { launchRoutes } from '../../../../../../lib/launches';

/** Puts a game on sale, once (plan 15 Launch gate); a founder's, with their passkey, audited. */
export async function POST(
  request: Request,
  context: { params: Promise<{ slug: string }> },
): Promise<Response> {
  return launchRoutes().putOnSale(request, (await context.params).slug);
}
