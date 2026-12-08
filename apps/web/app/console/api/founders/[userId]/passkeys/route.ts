import { consoleRoutes } from '../../../../../../lib/console';

/** A founder's passkeys, for revoking a lost one; owners only. */
export async function GET(
  request: Request,
  context: { params: Promise<{ userId: string }> },
): Promise<Response> {
  const { userId } = await context.params;
  return consoleRoutes().passkeys(request, userId);
}
