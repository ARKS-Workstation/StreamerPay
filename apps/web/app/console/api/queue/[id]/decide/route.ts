import { queueRoutes } from '../../../../../../lib/queue';

/** Decides a queue item; founders only, once, audited (plan 14.2). */
export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await context.params;
  return queueRoutes().decide(request, id);
}
