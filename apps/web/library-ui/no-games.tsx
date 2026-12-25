'use client';

import { ButtonLink, EmptyState } from '@sp/ui/components';
import { Gamepad2 } from 'lucide-react';

/**
 * The library before the first game (design 7.3, 9.3). A client component, as the empty state is one:
 * its icon could not be handed over from the server's page.
 */
export function NoGames() {
  return (
    <EmptyState
      icon={Gamepad2}
      title="No games yet."
      titleAs="h2"
      action={
        <ButtonLink variant="primary" href="/#games">
          Browse games
        </ButtonLink>
      }
    >
      That’s fixable.
    </EmptyState>
  );
}
