import { answerRoutes } from '../../../../lib/answers';

/** Saves a draft of the answer bank; owners only, audited (plan 11.3, P22). */
export function POST(request: Request): Promise<Response> {
  return answerRoutes().save(request);
}
