import { payRoute } from '../../../../../lib/checkout';

const pay = payRoute();

/** POST from the summary: opens the order (plan 6.1 steps 3 and 4). */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ slug: string }> },
): Promise<Response> {
  return pay(request, (await params).slug);
}
