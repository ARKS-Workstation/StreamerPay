import { termsNoticeRoutes } from '../../../../../lib/terms-notice';

/** Announces new Creator Terms to every creator; founders only, audited (Creator Terms 29.2). */
export async function POST(request: Request): Promise<Response> {
  return termsNoticeRoutes().announce(request);
}
