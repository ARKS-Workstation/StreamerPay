'use client';

import type { LucideIcon } from 'lucide-react';
import type { ButtonHTMLAttributes, MouseEvent } from 'react';

import { buttonClassName } from './button';
import { Icon } from './icon';
import { Loader } from './loader';
import { Tooltip } from './tooltip';

/**
 * An icon-only button (design 5.5, 7.2): 40×40 (32×32 compact), ghost or secondary, named by
 * `label` for assistive tech and shown in a tooltip on hover and focus.
 */
export function IconButton({
  icon,
  label,
  variant = 'ghost',
  size = 'md',
  loading = false,
  forceState,
  className,
  onClick,
  type = 'button',
  ...rest
}: {
  icon: LucideIcon;
  label: string;
  variant?: 'ghost' | 'secondary';
  size?: 'sm' | 'md';
  loading?: boolean;
  forceState?: 'hover' | 'active' | 'focus';
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children' | 'aria-label'>) {
  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    if (loading || rest['aria-disabled'] === true || rest['aria-disabled'] === 'true') {
      event.preventDefault();
      return;
    }
    onClick?.(event);
  };
  return (
    <Tooltip content={label}>
      <button
        {...rest}
        type={type}
        aria-label={label}
        aria-busy={loading || undefined}
        className={buttonClassName(variant, size, { loading, iconOnly: true, className })}
        onClick={handleClick}
        data-force={forceState}
      >
        {loading ? <Loader /> : <Icon icon={icon} size={size === 'sm' ? 16 : 20} />}
      </button>
    </Tooltip>
  );
}
