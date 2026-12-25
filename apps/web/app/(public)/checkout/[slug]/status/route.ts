import { standingRoute } from '../../../../../lib/thank-you';

const standing = standingRoute();

/** POST from the thank-you page while it waits for the money to be confirmed (plan 6.1 step 7). */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ slug: string }> },
): Promise<Response> {
  return standing(request, (await params).slug);
}
