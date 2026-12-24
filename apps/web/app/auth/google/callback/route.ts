import { signInRoutes } from '../../../../lib/sign-in';

/** GET from Google, with `code` and `state` or `error` (plan 9.1, 10.6). */
export function GET(request: Request): Promise<Response> {
  return signInRoutes('google').callback(request);
}
