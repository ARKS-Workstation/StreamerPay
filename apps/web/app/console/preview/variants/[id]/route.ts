import { variantRoutes } from '../../../../../lib/variants';

/** The email a variant sends, for the review page's frames; owners only (design 7.2). */
export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await context.params;
  return variantRoutes().preview(request, id);
}
