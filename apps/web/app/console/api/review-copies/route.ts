import { freeCopyRoutes } from '../../../../lib/free-copies';

/** Gives someone a review copy of a game, with a reason; founders only, audited (plan 4.1). */
export function POST(request: Request): Promise<Response> {
  return freeCopyRoutes().giveReviewCopy(request);
}
