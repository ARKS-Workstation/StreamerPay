import { gameRoutes } from '../../../../../lib/games';

/** Saves how a game's streams are found, with a reason; founders only, audited (plan 10.1). */
export async function POST(
  request: Request,
  context: { params: Promise<{ slug: string }> },
): Promise<Response> {
  const { slug } = await context.params;
  return gameRoutes().save(request, slug);
}
