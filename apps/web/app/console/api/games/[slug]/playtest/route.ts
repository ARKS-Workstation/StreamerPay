import { freeCopyRoutes } from '../../../../../../lib/free-copies';

/** Opens a game's playtest, or moves its end, with a reason; founders only, audited (T36). */
export async function POST(
  request: Request,
  context: { params: Promise<{ slug: string }> },
): Promise<Response> {
  const { slug } = await context.params;
  return freeCopyRoutes().openPlaytest(request, slug);
}
