import { licenceChangeRoute } from '../../../../../../lib/licences';

/** Decides something about the licence of somebody's copy; founders only, audited (plan 14.2). */
export async function POST(
  request: Request,
  context: { params: Promise<{ id: string; change: string }> },
): Promise<Response> {
  const { id, change } = await context.params;
  return licenceChangeRoute()(request, id, change);
}
