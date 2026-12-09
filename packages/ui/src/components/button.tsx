'use client';

import type { LucideIcon } from 'lucide-react';
import {
  useId,
  type AnchorHTMLAttributes,
  type ComponentPropsWithRef,
  type MouseEvent,
  type ReactNode,
} from 'react';

import styles from './button.module.css';
import { Icon } from './icon';
import { Loader } from './loader';

/**
 * Buttons (design 7.1, 7.2): primary (at most one per view), secondary, ghost and danger, at 32,
 * 40 or 48px. Loading keeps the width and shows the three-pixel loader. A button that cannot be
 * used says why: `disabledReason` keeps it focusable, marks it `aria-disabled`, shows the reason
 * under it and links it with `aria-describedby`; a click, Enter or Space then does nothing.
 */
export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';
export type ButtonSize = 'sm' | 'md' | 'lg';

interface CommonProps {
  variant?: ButtonVariant;
  size?: ButtonSize;
  icon?: LucideIcon;
  iconPosition?: 'start' | 'end';
  loading?: boolean;
  /** Why it can't be used now ("Add bank details first"), shown under it. */
  disabledReason?: string;
  /** Gallery only: show a state without the pointer. */
  forceState?: 'hover' | 'active' | 'focus';
  children: ReactNode;
}

export function buttonClassName(
  variant: ButtonVariant,
  size: ButtonSize,
  extra: { loading?: boolean; iconOnly?: boolean; className?: string | undefined } = {},
): string {
  return [
    styles.button,
    styles[variant],
    size === 'md' ? '' : styles[size],
    extra.iconOnly ? styles.icon : '',
    extra.loading ? styles.loading : '',
    't-label',
    'sp-press',
    extra.className ?? '',
  ]
    .filter(Boolean)
    .join(' ');
}

function Content({
  icon,
  iconPosition,
  size,
  children,
}: Pick<CommonProps, 'icon' | 'iconPosition' | 'children'> & { size: ButtonSize }) {
  const glyph = icon ? <Icon icon={icon} size={size === 'sm' ? 16 : 20} /> : null;
  return (
    <span className={styles.content}>
      {iconPosition === 'start' ? glyph : null}
      {children}
      {iconPosition === 'end' ? glyph : null}
    </span>
  );
}

// React 19 passes `ref` as a prop, so Radix's `asChild` triggers can hold one.
type ButtonProps = CommonProps & Omit<ComponentPropsWithRef<'button'>, 'children'>;

export function Button({
  variant = 'secondary',
  size = 'md',
  icon,
  iconPosition = 'start',
  loading = false,
  disabledReason,
  forceState,
  children,
  className,
  onClick,
  type = 'button',
  ...rest
}: ButtonProps) {
  const reasonId = useId();
  const inert = loading || Boolean(disabledReason);
  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    if (inert) {
      // A submit button marked aria-disabled would still submit its form.
      event.preventDefault();
      return;
    }
    onClick?.(event);
  };
  const button = (
    <button
      {...rest}
      type={type}
      className={buttonClassName(variant, size, { loading, className })}
      onClick={handleClick}
      aria-busy={loading || undefined}
      aria-disabled={disabledReason ? true : rest['aria-disabled']}
      aria-describedby={
        disabledReason
          ? [reasonId, rest['aria-describedby']].filter(Boolean).join(' ')
          : rest['aria-describedby']
      }
      data-force={forceState}
    >
      <Content icon={icon} iconPosition={iconPosition} size={size}>
        {children}
      </Content>
      {loading ? <Loader className={styles.loader} /> : null}
    </button>
  );
  // Always the same root, so a reason that comes or goes keeps the button (and its focus): with
  // no reason the wrapper makes no box of its own.
  return (
    <span className={disabledReason ? styles.withReason : 'sp-contents'}>
      {button}
      {disabledReason ? (
        <span id={reasonId} className={`t-body-sm ${styles.reason}`}>
          {disabledReason}
        </span>
      ) : null}
    </span>
  );
}

type ButtonLinkProps = Omit<CommonProps, 'loading' | 'disabledReason'> &
  Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'children'> & { href: string };

/** A link that looks like a button, for navigation (the same variants and sizes). */
export function ButtonLink({
  variant = 'secondary',
  size = 'md',
  icon,
  iconPosition = 'start',
  forceState,
  children,
  className,
  ...rest
}: ButtonLinkProps) {
  return (
    <a {...rest} className={buttonClassName(variant, size, { className })} data-force={forceState}>
      <Content icon={icon} iconPosition={iconPosition} size={size}>
        {children}
      </Content>
    </a>
  );
}
