import { answerRoutes } from '../../../../../../lib/answers';

/** Takes an answer out of use, or throws a draft away; owners only, audited (P22). */
export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await context.params;
  return answerRoutes().retire(request, id);
}
