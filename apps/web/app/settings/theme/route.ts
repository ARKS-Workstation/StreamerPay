import { themeCookie, THEMES, type ThemeSetting } from '@sp/ui/theme';

import { webPublicOrigin } from '../../../lib/env';
import { errorResponse, readFormBody } from '../../../lib/http';
import { sameSitePath } from '../../../lib/paths';

/**
 * POST (a plain form, `theme` and `returnTo`): stores the Dark, Light or System setting in a
 * cookie (design 12.3) and goes back to the page it came from. It works without JavaScript. The
 * proxy has already refused a post from another origin (CSRF).
 */
export async function POST(request: Request): Promise<Response> {
  const form = await readFormBody(request, 1024);
  if (!form.ok) return form.response;
  const theme = form.value.get('theme') ?? '';
  if (!(THEMES as readonly string[]).includes(theme)) {
    return errorResponse(request, 400, 'invalid_request', 'Choose dark, light or system.');
  }
  return new Response(null, {
    status: 303,
    headers: {
      Location: sameSitePath(form.value.get('returnTo')),
      'Set-Cookie': themeCookie(theme as ThemeSetting, webPublicOrigin().startsWith('https://')),
      'Cache-Control': 'no-store',
    },
  });
}
