import { freeCopyRoutes } from '../../../../../../lib/free-copies';

/** Takes back a review copy that nobody has used, with a reason; founders only, audited. */
export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await context.params;
  return freeCopyRoutes().takeBackReviewCopy(request, id);
}
