import { CircleAlert } from 'lucide-react';
import type { ComponentPropsWithoutRef } from 'react';

import { Icon } from './icon';
import styles from './problem-text.module.css';

/**
 * What went wrong, said where it did (design 7.1): a 16px icon and the words, in the danger colour,
 * which never says it alone (2.5). A field has it as its error; it also stands by itself under what
 * was pressed.
 */
export function ProblemText({
  as: Tag = 'p',
  className,
  children,
  ...rest
}: { as?: 'p' | 'span' } & ComponentPropsWithoutRef<'p'>) {
  return (
    <Tag {...rest} className={['t-body-sm', styles.problem, className].filter(Boolean).join(' ')}>
      <Icon icon={CircleAlert} size={16} />
      <span>{children}</span>
    </Tag>
  );
}
