import { freeCopyRoutes } from '../../../../../../../lib/free-copies';

/** Has us tell creators and leads that a game's playtest is open (T36); a founder's, audited. */
export async function POST(
  request: Request,
  context: { params: Promise<{ slug: string }> },
): Promise<Response> {
  return freeCopyRoutes().tellOfPlaytest(request, (await context.params).slug);
}
