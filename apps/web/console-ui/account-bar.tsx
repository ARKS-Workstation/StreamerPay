'use client';

import { Button, buttonClassName, Icon, IconButton } from '@sp/ui/components';
import { LogOut, UserRound } from 'lucide-react';

import { CONSOLE_SIGN_IN, SIGN_OUT_PATH } from '../lib/paths';
import styles from './console.module.css';

/**
 * The top bar's right side: the signed-in founder (to their account page) and "Sign out". On a
 * phone both are icons, so the bar fits; only the ones shown are in the accessibility tree.
 */
export function AccountBar({ email }: { email: string }) {
  return (
    <div className={styles.accountBar}>
      <a href="/console/account" className={`t-body-sm ${styles.founder} ${styles.wide}`}>
        {email}
      </a>
      <a
        href="/console/account"
        aria-label={`Account, ${email}`}
        className={buttonClassName('ghost', 'md', { iconOnly: true, className: styles.narrow })}
      >
        <Icon icon={UserRound} size={20} />
      </a>
      <form method="post" action={SIGN_OUT_PATH}>
        <input type="hidden" name="returnTo" value={CONSOLE_SIGN_IN} />
        <Button type="submit" variant="ghost" size="sm" icon={LogOut} className={styles.wide}>
          Sign out
        </Button>
        <IconButton type="submit" icon={LogOut} label="Sign out" className={styles.narrow} />
      </form>
    </div>
  );
}
