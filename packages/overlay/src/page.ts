import { buildOverlay } from './build';

/**
 * The page, ready to serve. In development and in tests it is made here, when the api starts. In the
 * api's own bundle this file is replaced by what it would have made (`apps/api/tsup.config.ts`), so
 * that nothing is built where the api runs.
 */
export const overlayPage = await buildOverlay();
