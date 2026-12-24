import { codeRoutes } from '../../../lib/creator-code';

const { apply } = codeRoutes();

/** POST `code`, `returnTo`: a creator code typed on a game's page (plan 6.1 step 1). */
export function POST(request: Request, context: unknown): Promise<Response> {
  return apply(request, context);
}
