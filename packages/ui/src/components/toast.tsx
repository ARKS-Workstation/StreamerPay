'use client';

import * as RadixToast from '@radix-ui/react-toast';
import { CircleAlert, CircleCheck, Info, TriangleAlert, X, type LucideIcon } from 'lucide-react';
import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';

import { hold } from '../../tokens';
import { Button } from './button';
import { Icon } from './icon';
import { IconButton } from './icon-button';
import styles from './toast.module.css';

/**
 * Toasts (design 6.2, 7.2) on Radix: bottom right (top centre on mobile), on screen for
 * `--sp-hold-toast` with the timer paused while pointed at or focused; errors stay until
 * dismissed. At most 3 at once: a fourth closes the oldest. Announced politely, errors at once.
 */
export type ToastTone = 'info' | 'success' | 'warning' | 'danger';

export interface ToastInput {
  title: string;
  body?: string;
  tone?: ToastTone;
  /** One optional action, with alternative text for screen readers (Radix requires one). */
  action?: { label: string; altText: string; onClick: () => void };
}

interface ShownToast extends ToastInput {
  id: number;
  open: boolean;
}

const ICON: Record<ToastTone, LucideIcon> = {
  info: Info,
  success: CircleCheck,
  warning: TriangleAlert,
  danger: CircleAlert,
};

export const MAX_TOASTS = 3;

const ToastContext = createContext<((toast: ToastInput) => void) | null>(null);

/** Shows a toast: `const toast = useToast(); toast({ title: 'Link made.' })`. */
export function useToast(): (toast: ToastInput) => void {
  const show = useContext(ToastContext);
  if (!show) throw new Error('useToast needs a ToastProvider');
  return show;
}

export function ToastProvider({
  children,
  label = 'Notifications',
}: {
  children: ReactNode;
  label?: string;
}) {
  const [toasts, setToasts] = useState<ShownToast[]>([]);
  const next = useRef(0);

  const show = useCallback((toast: ToastInput) => {
    next.current += 1;
    const id = next.current;
    setToasts((current) => {
      const open = current.filter((t) => t.open);
      const excess = open.length + 1 - MAX_TOASTS;
      const closing = new Set(open.slice(0, Math.max(0, excess)).map((t) => t.id));
      return [
        ...current.map((t) => (closing.has(t.id) ? { ...t, open: false } : t)),
        { ...toast, id, open: true },
      ];
    });
  }, []);

  const close = (id: number) =>
    setToasts((current) => current.map((t) => (t.id === id ? { ...t, open: false } : t)));
  // A closed toast is dropped once its exit has played.
  const drop = (id: number) => setToasts((current) => current.filter((t) => t.id !== id));

  return (
    <ToastContext value={useMemo(() => show, [show])}>
      <RadixToast.Provider duration={hold.toast} label={label} swipeDirection="right">
        {children}
        {toasts.map((toast) => {
          const tone = toast.tone ?? 'info';
          return (
            <RadixToast.Root
              key={toast.id}
              open={toast.open}
              onOpenChange={(open) => (open ? undefined : close(toast.id))}
              onAnimationEnd={() => (toast.open ? undefined : drop(toast.id))}
              type={tone === 'danger' ? 'foreground' : 'background'}
              // Errors don't dismiss themselves (7.2).
              duration={tone === 'danger' ? Number.POSITIVE_INFINITY : hold.toast}
              className={`sp-toast ${styles.toast} ${styles[tone]}`}
              data-tone={tone}
            >
              <Icon icon={ICON[tone]} size={20} className={styles.icon} />
              <div className={styles.text}>
                <RadixToast.Title className={`t-label ${styles.title}`}>
                  {toast.title}
                </RadixToast.Title>
                {toast.body ? (
                  <RadixToast.Description className={`t-body-sm ${styles.body}`}>
                    {toast.body}
                  </RadixToast.Description>
                ) : null}
              </div>
              <div className={styles.actions}>
                {toast.action ? (
                  <RadixToast.Action altText={toast.action.altText} asChild>
                    <Button size="sm" variant="ghost" onClick={toast.action.onClick}>
                      {toast.action.label}
                    </Button>
                  </RadixToast.Action>
                ) : null}
                <RadixToast.Close asChild>
                  <IconButton icon={X} label="Dismiss" size="sm" />
                </RadixToast.Close>
              </div>
            </RadixToast.Root>
          );
        })}
        <RadixToast.Viewport className={styles.viewport} />
      </RadixToast.Provider>
    </ToastContext>
  );
}
