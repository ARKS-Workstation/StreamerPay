import { queueRoutes } from '../../../../../../lib/queue';

/** Shows a founder the email that a decision would send, and sends nothing (plan 11.3, P22). */
export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await context.params;
  return queueRoutes().letter(request, id);
}
