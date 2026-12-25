import { peopleRoutes } from '../../../../../../lib/people';

/** Deletes a buyer's account; founders only, audited (Buyer Terms 18.4, 18.9). */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  return peopleRoutes().remove(request, (await params).id);
}
