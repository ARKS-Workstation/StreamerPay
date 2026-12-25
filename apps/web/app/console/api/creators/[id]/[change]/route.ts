import { creatorChangeRoute } from '../../../../../../lib/creator-changes';

/** Changes something about a creator's account; founders only, audited (plan 14.2). */
export async function POST(
  request: Request,
  context: { params: Promise<{ id: string; change: string }> },
): Promise<Response> {
  const { id, change } = await context.params;
  return creatorChangeRoute()(request, id, change);
}
