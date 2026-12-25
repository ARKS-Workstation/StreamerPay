import { ownVideoRoutes } from '../../../../../lib/own-videos';

/** GET: the picture of a video on the signed-in creator's own list (plan 9.4). */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ video: string }> },
): Promise<Response> {
  return ownVideoRoutes().picture(request, (await params).video);
}
