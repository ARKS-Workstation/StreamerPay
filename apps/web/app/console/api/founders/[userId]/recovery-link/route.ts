import { consoleRoutes } from '../../../../../../lib/console';

/** Issues a recovery registration link for another owner (plan 3.9); owners only, audited. */
export async function POST(
  request: Request,
  context: { params: Promise<{ userId: string }> },
): Promise<Response> {
  const { userId } = await context.params;
  return consoleRoutes().recoveryLink(request, userId);
}
