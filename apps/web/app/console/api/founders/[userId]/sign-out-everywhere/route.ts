import { consoleRoutes } from '../../../../../../lib/console';

/** Ends every session of a founder (runbook); owners only, audited. */
export async function POST(
  request: Request,
  context: { params: Promise<{ userId: string }> },
): Promise<Response> {
  const { userId } = await context.params;
  return consoleRoutes().signOutEverywhere(request, userId);
}
