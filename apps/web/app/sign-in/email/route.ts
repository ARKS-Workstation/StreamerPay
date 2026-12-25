import { emailSignInRoutes } from '../../../lib/email-sign-in';

/** POST: an address that wants a sign-in code (plan 6.1 step 2). */
export function POST(request: Request): Promise<Response> {
  return emailSignInRoutes().send(request);
}
