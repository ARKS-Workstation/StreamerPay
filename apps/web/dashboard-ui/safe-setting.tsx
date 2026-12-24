'use client';

import { ConfirmDialog, Switch } from '@sp/ui/components';
import { useState } from 'react';

import { liveWords, useSafeControl } from './streamer-safe';

/**
 * Streamer-safe mode as a plain switch (design 8.1), for anyone who cannot hold a key or a button
 * for a second. While they are live, turning it off asks first instead.
 */
export function SafeSetting() {
  const { on, live, turnOn, turnOff } = useSafeControl();
  const [asking, setAsking] = useState(false);
  const ask = () => setAsking(true);
  return (
    <>
      <Switch
        label="Streamer-safe mode"
        note="Hides amounts, payout details and your email on this dashboard."
        checked={on}
        onCheckedChange={(next) => {
          if (next) turnOn();
          else if (live) ask();
          else turnOff(false, ask);
        }}
      />
      <ConfirmDialog
        open={asking}
        onOpenChange={setAsking}
        destructive
        title={`${liveWords(live)}. Show your amounts?`}
        description="Everyone watching your screen can read them."
        confirmLabel="Show amounts"
        cancelLabel="Keep them hidden"
        onConfirm={() => turnOff(true)}
      />
    </>
  );
}
