import {
  localeFromAcceptLanguage,
  TIME_ZONE_COOKIE,
  timeZoneFromCookie,
  type DateContext,
} from '@sp/ui/format';
import { cookies, headers } from 'next/headers';

/**
 * How this request's reader reads dates (design 4.3): the first Accept-Language entry (else
 * en-US) and the zone the browser wrote to the `tz` cookie (else UTC). The server formats with
 * these and passes them to client components, so both render the same string.
 */
export async function readerDateContext(): Promise<DateContext> {
  const [headerList, cookieStore] = await Promise.all([headers(), cookies()]);
  return {
    locale: localeFromAcceptLanguage(headerList.get('accept-language')),
    timeZone: timeZoneFromCookie(cookieStore.get(TIME_ZONE_COOKIE)?.value),
  };
}
