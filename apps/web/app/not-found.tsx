import { PublicChrome } from '../chrome/public-chrome';
import { NotFoundState } from '../chrome/system-states';

/**
 * The 404 page for a URL no route matches (design 7.3): the empty state in the public layout,
 * which a URL outside every layout does not otherwise get.
 */
export default function NotFound() {
  return (
    <PublicChrome>
      <NotFoundState />
    </PublicChrome>
  );
}
