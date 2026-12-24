import { avatarResponse } from '../../../../../lib/avatar';
import { creatorAt } from '../../../../../lib/creator-page';

/** GET: the picture of a streamer's channel, while they have a page to show it on (plan 9.9). */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ handle: string }> },
): Promise<Response> {
  const creator = await creatorAt((await params).handle);
  return avatarResponse(creator?.avatarUrl ?? null);
}
