'use client';

import { useState, type ReactNode } from 'react';

/**
 * The bank details form, or the sign-in that comes before it (plan 7.4, design 7.3). The dashboard asks
 * for its pages again every minute, and a sign-in counts as a moment ago for 15 of them, so the form
 * would go from under somebody who looks for their IBAN. Once it is open it stays, as it was sent then:
 * the server asks for the sign-in when they save.
 */
export function PayoutDetailsStep({
  fresh,
  ask,
  signIn,
}: {
  /** They signed in a moment ago. */
  fresh: boolean;
  /** The form; null when they did not. */
  ask: ReactNode;
  signIn: ReactNode;
}) {
  const [open, setOpen] = useState(ask);
  if (fresh && !open) setOpen(ask);
  return open ?? signIn;
}
