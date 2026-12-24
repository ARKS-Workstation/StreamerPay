import { codeRoutes } from '../../../lib/creator-code';

const { remove } = codeRoutes();

/** POST `returnTo`: "Remove code" (plan 6.1 step 1, T11). */
export function POST(request: Request): Promise<Response> {
  return remove(request);
}
