import { TIME_ZONE_COOKIE } from '@sp/ui/format';
import { cookies } from 'next/headers';

import { TimeZoneCookie } from './time-zone-cookie';

/**
 * Remembers a signed-in reader's time zone, so the server writes their dates in it (design 4.3).
 * For the pages of someone who is signed in only: a visitor gets no such cookie (Cookie and
 * Device Notice 3.1).
 */
export async function ReaderTimeZone() {
  return <TimeZoneCookie current={(await cookies()).get(TIME_ZONE_COOKIE)?.value} />;
}
