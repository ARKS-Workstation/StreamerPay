import { Icon } from '@sp/ui/components';
import { Info } from 'lucide-react';

import styles from './game-page.module.css';

const list = new Intl.ListFormat('en-US', { type: 'conjunction' });

/** What a game with difficult content holds, in one line: "Content notice: horror themes". */
export const contentNotice = (descriptors: readonly string[]): string =>
  `Content notice: ${list.format(descriptors)}`;

/**
 * The content notice (design 7.2, plan 14.1): a quiet row under the pitch, and the same line over
 * the trailer's still, before anything plays. Nothing for a game that needs none.
 */
export function ContentNotice({ descriptors }: { descriptors: readonly string[] }) {
  if (descriptors.length === 0) return null;
  return (
    <p className={`t-body-sm ${styles.notice}`} data-content-notice="">
      <Icon icon={Info} size={16} />
      <span>{contentNotice(descriptors)}</span>
    </p>
  );
}
