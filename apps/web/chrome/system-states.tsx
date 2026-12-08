'use client';

import { ButtonLink, EmptyState } from '@sp/ui/components';
import { Compass } from 'lucide-react';

import styles from './chrome.module.css';

/**
 * The 404 page's content (design 7.3, 9.3), in the empty-state layout: what happened, then the
 * way on, to the store and to help.
 */
export function NotFoundState() {
  return (
    <div className={styles.systemState} data-system-state="404">
      <EmptyState
        icon={Compass}
        title="This page respawned somewhere else."
        titleAs="h1"
        action={
          <div className={styles.systemActions}>
            <ButtonLink href="/" variant="secondary">
              Browse games
            </ButtonLink>
            <ButtonLink href="/help" variant="ghost">
              Get help
            </ButtonLink>
          </div>
        }
      >
        Or it never existed.
      </EmptyState>
    </div>
  );
}
