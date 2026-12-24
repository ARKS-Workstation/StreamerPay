import { answerRoutes } from '../../../../../../lib/answers';

/** Approves a draft of the answer bank that passes the check; owners only, audited (P22). */
export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await context.params;
  return answerRoutes().approve(request, id);
}
