import type { LucideIcon } from 'lucide-react';

import { Icon } from './icon';
import styles from './status-chip.module.css';

export type StatusTone = 'success' | 'warning' | 'danger' | 'info' | 'neutral';

/**
 * A state chip for things that are not money (design 7.2: a kill switch's Running or Paused):
 * the tone's colour mixed into surface-1 as an opaque fill, the icon and word in the full tone
 * colour, as the money state chips are drawn (2.3), so the word never relies on colour alone.
 * `neutral` is for what is neither good nor bad, in quiet text.
 */
export function StatusChip({
  tone,
  label,
  icon,
}: {
  tone: StatusTone;
  label: string;
  icon: LucideIcon;
}) {
  return (
    <span className={`t-body-sm ${styles.chip}`} data-tone={tone} data-status-chip={label}>
      <Icon icon={icon} size={14} />
      {label}
    </span>
  );
}
