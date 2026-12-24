import { creatorTermsRoutes } from '../../../../../lib/creator-terms';

/** POST `version`: "I agree" on the terms screen (plan 9.1). */
export function POST(request: Request): Promise<Response> {
  return creatorTermsRoutes().agree(request);
}
