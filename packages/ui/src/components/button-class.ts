import type { ButtonSize, ButtonVariant } from './button';
import styles from './button.module.css';

/**
 * The classes of a button (design 7.1, 7.2), for an element that `Button` cannot be, such as a
 * `<summary>`. In a module of its own, as a server component can only call what is not client code.
 */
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
