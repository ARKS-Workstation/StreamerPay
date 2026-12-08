import { variantRoutes } from '../../../../../../lib/variants';

/** Retires a variant, with a reason; owners only, audited (plan 11.6). */
export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await context.params;
  return variantRoutes().retire(request, id);
}
