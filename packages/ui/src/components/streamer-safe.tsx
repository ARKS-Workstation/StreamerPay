'use client';

import { createContext, useContext, useMemo, useState, type ReactNode } from 'react';

/**
 * Streamer-safe mode (design 8.1): while on, every money amount, payout detail, the account email
 * and the overlay URL are masked before render, so the real value never sits in the DOM. The
 * dashboard's top-bar toggle and the `s` shortcut drive it; components read `useStreamerSafe()`.
 */
interface StreamerSafe {
  on: boolean;
  setOn: (on: boolean) => void;
}

const StreamerSafeContext = createContext<StreamerSafe>({ on: false, setOn: () => undefined });

export function useStreamerSafe(): StreamerSafe {
  return useContext(StreamerSafeContext);
}

export function StreamerSafeProvider({
  initial = false,
  children,
}: {
  /** What the server says: on at first render, and turned on later when it says so (plan 10.1). */
  initial?: boolean;
  children: ReactNode;
}) {
  const [on, setOn] = useState(initial);
  // The server can turn it on in an open page, never off: that is the streamer's to do.
  const [said, setSaid] = useState(initial);
  if (said !== initial) {
    setSaid(initial);
    if (initial) setOn(true);
  }
  return (
    <StreamerSafeContext value={useMemo(() => ({ on, setOn }), [on])}>
      {children}
    </StreamerSafeContext>
  );
}

/** What a masked amount shows, whatever the value: always the same width (8.1). */
export const MONEY_MASK = '$ ••••';

/** What any other masked detail shows, whatever it is (8.1). */
export const PRIVATE_MASK = '••••';
