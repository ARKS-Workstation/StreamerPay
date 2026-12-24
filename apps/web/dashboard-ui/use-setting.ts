'use client';

import { useToast } from '@sp/ui/components';
import { useRouter } from 'next/navigation';
import { startTransition, useEffect, useRef, useState } from 'react';

import type { Saved } from './save-setting';

/**
 * A setting as a control shows it (design 7.3): it changes at once and is saved behind that. While
 * one change is being saved, only the last of those that follow waits to be saved after it. When
 * that one cannot be saved, the control goes back to the last one that was, and says so.
 */
export function useSetting<T>(
  /** What the server says is saved. */
  saved: T,
  save: (next: T) => Promise<Saved>,
  /** Does what the setting is about, where the page itself has to change. */
  apply?: (value: T) => void,
): [shown: T, choose: (next: T) => void] {
  const router = useRouter();
  const toast = useToast();
  /** What they chose, until the page the server sends says the same. */
  const [chosen, setChosen] = useState<{ value: T } | null>(null);
  const waiting = useRef<{ value: T } | null>(null);
  const saving = useRef(false);
  const last = useRef(saved);
  useEffect(() => {
    last.current = saved;
  }, [saved]);

  const saveWaiting = async () => {
    if (saving.current) return;
    saving.current = true;
    let stored = false;
    for (let change = waiting.current; change; change = waiting.current) {
      waiting.current = null;
      const result = await save(change.value);
      if (result.ok) {
        last.current = change.value;
        stored = true;
      } else if (!waiting.current) {
        toast({ tone: 'danger', title: 'We didn’t save that.', body: result.message });
        setChosen({ value: last.current });
        apply?.(last.current);
      }
    }
    saving.current = false;
    startTransition(() => {
      setChosen(null);
      if (stored) router.refresh();
    });
  };
  const choose = (next: T) => {
    waiting.current = { value: next };
    setChosen({ value: next });
    apply?.(next);
    void saveWaiting();
  };
  return [chosen ? chosen.value : saved, choose];
}
