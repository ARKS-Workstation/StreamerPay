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
  /** On at first render (from the server: on while live, plan 10.1). */
  initial?: boolean;
  children: ReactNode;
}) {
  const [on, setOn] = useState(initial);
  return (
    <StreamerSafeContext value={useMemo(() => ({ on, setOn }), [on])}>
      {children}
    </StreamerSafeContext>
  );
}

/** What a masked amount shows, whatever the value: always the same width (8.1). */
export const MONEY_MASK = '$ ••••';
