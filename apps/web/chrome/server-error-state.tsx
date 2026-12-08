'use client';

import { Button, EmptyState } from '@sp/ui/components';
import { RotateCw, ServerCrash } from 'lucide-react';

import styles from './chrome.module.css';

/**
 * The 500 page's content (design 7.3, 9.3), in the empty-state layout: what happened, that no
 * money moved, and Retry, which renders the page again.
 */
export function ServerErrorState({ retry }: { retry: () => void }) {
  return (
    <div className={styles.systemState} data-system-state="500">
      <EmptyState
        icon={ServerCrash}
        title="Something broke on our side."
        titleAs="h1"
        action={
          <Button variant="secondary" icon={RotateCw} onClick={retry}>
            Retry
          </Button>
        }
      >
        Nothing was charged.
      </EmptyState>
    </div>
  );
}
