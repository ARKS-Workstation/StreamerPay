import { consoleRoutes } from '../../../../../../../../lib/console';

/** Revokes a founder's passkey and ends their sessions (runbook); owners only, audited. */
export async function POST(
  request: Request,
  context: { params: Promise<{ userId: string; passkeyId: string }> },
): Promise<Response> {
  const { userId, passkeyId } = await context.params;
  return consoleRoutes().revokePasskey(request, userId, passkeyId);
}
