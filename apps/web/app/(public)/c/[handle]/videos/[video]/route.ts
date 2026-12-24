import { creatorPageVideos } from '@sp/db';
import { videoPictureUrl } from '@sp/domain';

import { avatarResponse } from '../../../../../../lib/avatar';
import { webYouTube } from '../../../../../../lib/channel-check';
import { creatorAt } from '../../../../../../lib/creator-page';
import { webSql } from '../../../../../../lib/db';

/** GET: the picture of a video, while it is one that the streamer's page shows (plan 9.9). */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ handle: string; video: string }> },
): Promise<Response> {
  const { handle, video } = await params;
  const creator = await creatorAt(handle);
  const videos = creator ? await creatorPageVideos(webSql(), creator.creatorId) : [];
  const shown = videos.some(({ id }) => id === video);
  return avatarResponse(shown ? videoPictureUrl(video, webYouTube().standIns[0]) : null);
}
