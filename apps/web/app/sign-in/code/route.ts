import { emailSignInRoutes } from '../../../lib/email-sign-in';

/** POST: the code from the email, which signs the browser in (plan 6.1 step 2). */
export function POST(request: Request): Promise<Response> {
  return emailSignInRoutes().enter(request);
}
