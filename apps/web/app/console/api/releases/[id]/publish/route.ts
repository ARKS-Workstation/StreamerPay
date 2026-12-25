import { releaseRoutes } from '../../../../../../lib/releases';

/** Publishes a release to the players of its channel (plan 8.4, 14.2); a founder's, audited. */
export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  return releaseRoutes().publish(request, (await context.params).id);
}
