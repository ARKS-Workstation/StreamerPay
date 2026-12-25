import { LIBRARY_PATH } from '@sp/domain';

/** The devices that somebody's games are on (design 7.3 Manage devices); of one game, its part. */
export const devicesPath = (slug?: string): string =>
  `${LIBRARY_PATH}/devices${slug ? `#${slug}` : ''}`;
