import { freeCopyRoutes } from '../../../../../../../lib/free-copies';

/** Ends a game's playtest now, with a reason; founders only, audited (T36). */
export async function POST(
  request: Request,
  context: { params: Promise<{ slug: string }> },
): Promise<Response> {
  const { slug } = await context.params;
  return freeCopyRoutes().endPlaytest(request, slug);
}
