import { notifyRoutes } from '../../../../../lib/notify';

/** POST `t`: the button of the notify-me confirmation page (plan 9.5). */
export function POST(request: Request): Promise<Response> {
  return notifyRoutes().confirm(request);
}
