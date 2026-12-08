'use client';

import { ServerErrorState } from '../../../chrome/server-error-state';

/** A page in this layout failed: the 500 state inside the layout (design 7.3). */
export default function LayoutError({ retry }: { retry: () => void }) {
  return <ServerErrorState retry={retry} />;
}
