'use client';

import { ServerErrorState } from '../chrome/server-error-state';

/**
 * A layout itself failed (its header could not render): the 500 state on its own, under the
 * root layout, so the page still says what happened and that nothing was charged (design 7.3).
 */
export default function RootError({ retry }: { retry: () => void }) {
  return (
    <main>
      <ServerErrorState retry={retry} />
    </main>
  );
}
