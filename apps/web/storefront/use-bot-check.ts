import { useEffect, useRef, type RefObject } from 'react';

import type { BotCheckWidget } from '../lib/bot-check';
import { createBotCheck, type BotCheck } from './turnstile';

/**
 * The bot check of a form in a component. `container` goes on an empty element of the form's own;
 * `ready` hands out the check, made the first time that it is asked for, or null while the site
 * has no keys for one. It goes when the form does.
 */
export function useBotCheck(
  widget: BotCheckWidget | null,
  action: string,
): { container: RefObject<HTMLDivElement | null>; ready: () => BotCheck | null } {
  const container = useRef<HTMLDivElement>(null);
  const check = useRef<BotCheck | null>(null);

  useEffect(() => {
    const element = container.current;
    return () => {
      // React runs every effect twice in development, with the form in place all the while:
      // somebody may be waiting for its check already.
      if (element?.isConnected) return;
      check.current?.stop();
      check.current = null;
    };
  }, []);

  const ready = () => {
    if (widget && container.current) {
      check.current ??= createBotCheck(widget, action, container.current);
    }
    return check.current;
  };
  return { container, ready };
}
