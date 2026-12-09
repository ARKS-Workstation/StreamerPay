import { joinRoutes } from '../../../../lib/join';

/** POST `provider`, `t`, `ref`: a sign-in button on `/join` was pressed (plan 11.2). */
export function POST(request: Request): Promise<Response> {
  return joinRoutes().start(request);
}
