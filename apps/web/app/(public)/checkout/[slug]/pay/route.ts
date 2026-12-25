import { payRoute } from '../../../../../lib/checkout';

const pay = payRoute();

/** POST from the summary: opens the order and leads on to Stripe's page (plan 6.1 steps 3 to 5). */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ slug: string }> },
): Promise<Response> {
  return pay(request, (await params).slug);
}
