import { termsNoticeRoutes } from '../../../../../lib/terms-notice';

/** Shows the notice about new Creator Terms as it would go out; founders only, changes nothing. */
export async function POST(request: Request): Promise<Response> {
  return termsNoticeRoutes().check(request);
}
