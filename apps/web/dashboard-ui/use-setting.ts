'use client';

import { useToast } from '@sp/ui/components';
import { useRouter } from 'next/navigation';
import { startTransition, useRef, useState } from 'react';

import type { Saved } from './save-setting';

/**
 * A setting as a control shows it (design 7.3): it changes at once and is saved behind that, one
 * change after the other. When a change cannot be saved it goes back to the last one that was,
 * and says so.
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
  const last = useRef(saved);
  const wanted = useRef(saved);
  const saving = useRef<Promise<unknown>>(Promise.resolve());
  const choose = (next: T) => {
    wanted.current = next;
    setChosen({ value: next });
    apply?.(next);
    saving.current = saving.current.then(async () => {
      const result = await save(next);
      if (result.ok) last.current = next;
      else toast({ tone: 'danger', title: 'We didn’t save that.', body: result.message });
      // Changed again meanwhile: that one is still to be saved, and has the last word.
      if (wanted.current !== next) return;
      if (result.ok) {
        startTransition(() => {
          setChosen(null);
          router.refresh();
        });
        return;
      }
      wanted.current = last.current;
      setChosen({ value: last.current });
      apply?.(last.current);
    });
  };
  return [chosen ? chosen.value : saved, choose];
}
