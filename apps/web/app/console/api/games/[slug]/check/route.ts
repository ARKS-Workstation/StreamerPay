import { gameRoutes } from '../../../../../../lib/games';

/** What a game's settings would come to, without saving them; founders only (plan 10.1). */
export async function POST(
  request: Request,
  context: { params: Promise<{ slug: string }> },
): Promise<Response> {
  const { slug } = await context.params;
  return gameRoutes().check(request, slug);
}
