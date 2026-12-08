import { webPublicOrigin } from './env';
import { errorResponse, readFormBody } from './http';
import { sameSitePath } from './paths';

/**
 * A display setting kept in a cookie (theme, motion): a plain form posts `<field>` and
 * `returnTo`, the cookie is set and the browser goes back to the page it came from. It works
 * without JavaScript; the proxy has already refused a post from another origin (CSRF).
 */
export function cookieSettingHandler<T extends string>(options: {
  field: string;
  values: readonly T[];
  cookie: (value: T, secure: boolean) => string;
  refusal: string;
}): (request: Request) => Promise<Response> {
  return async (request) => {
    const form = await readFormBody(request, 1024);
    if (!form.ok) return form.response;
    const value = form.value.get(options.field) ?? '';
    if (!(options.values as readonly string[]).includes(value)) {
      return errorResponse(request, 400, 'invalid_request', options.refusal);
    }
    return new Response(null, {
      status: 303,
      headers: {
        Location: sameSitePath(form.value.get('returnTo')),
        'Set-Cookie': options.cookie(value as T, webPublicOrigin().startsWith('https://')),
        'Cache-Control': 'no-store',
      },
    });
  };
}
