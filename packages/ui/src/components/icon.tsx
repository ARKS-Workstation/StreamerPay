import type { LucideIcon } from 'lucide-react';

/**
 * Every icon goes through this wrapper (design 5.5): Lucide's outline set at 16, 20 or 24px,
 * stroke 2 at 16 and 1.5 above (thin strokes break up when small), in the text colour around it.
 * An icon is decorative unless it carries a `label`, which makes it an image with that name.
 */
/** 16, 20 or 24px (design 5.5); 14px only inside money state chips (7.2). */
export type IconSize = 14 | 16 | 20 | 24;

export function Icon({
  icon: Glyph,
  size = 20,
  label,
  className,
}: {
  icon: LucideIcon;
  size?: IconSize;
  label?: string;
  className?: string;
}) {
  return (
    <Glyph
      size={size}
      strokeWidth={size <= 16 ? 2 : 1.5}
      absoluteStrokeWidth={false}
      color="currentColor"
      className={className}
      focusable="false"
      {...(label ? { role: 'img', 'aria-label': label } : { 'aria-hidden': true })}
    />
  );
}
