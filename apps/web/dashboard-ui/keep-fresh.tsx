'use client';

import { useRouter } from 'next/navigation';
import { useEffect } from 'react';

const MINUTE_MS = 60_000;

/**
 * Keeps an open dashboard up to date, so its numbers move while the streamer watches (design 7.2):
 * the page is asked for again every minute while it is in view, and once when the streamer comes
 * back to it after longer than that. What they had typed or opened stays.
 */
export function KeepFresh() {
  const { refresh } = useRouter();
  useEffect(() => {
    let last = Date.now();
    const catchUp = () => {
      if (document.visibilityState !== 'visible' || Date.now() - last < MINUTE_MS) return;
      last = Date.now();
      refresh();
    };
    const timer = setInterval(catchUp, MINUTE_MS);
    document.addEventListener('visibilitychange', catchUp);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', catchUp);
    };
  }, [refresh]);
  return null;
}
