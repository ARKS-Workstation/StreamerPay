'use client';

import { TIME_ZONE_COOKIE } from '@sp/ui/format';
import { useEffect } from 'react';

/**
 * Writes the browser's IANA time zone to the `tz` cookie on first load, and again if it changes
 * (design 4.3), so the server can format dates in the reader's zone. Renders nothing.
 */
export function TimeZoneCookie({ current }: { current: string | undefined }) {
  useEffect(() => {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    // IANA names use only cookie-safe characters; anything else is left alone.
    if (zone && zone !== current && /^[A-Za-z0-9_+/-]{1,64}$/.test(zone)) {
      const secure = window.location.protocol === 'https:' ? '; Secure' : '';
      document.cookie = `${TIME_ZONE_COOKIE}=${zone}; Path=/; Max-Age=31536000; SameSite=Lax${secure}`;
    }
  }, [current]);
  return null;
}
