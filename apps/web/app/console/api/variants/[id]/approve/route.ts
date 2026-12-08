import { variantRoutes } from '../../../../../../lib/variants';

/** Approves a draft that passes the validator, signed; owners only, audited (plan 11.6). */
export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await context.params;
  return variantRoutes().approve(request, id);
}
