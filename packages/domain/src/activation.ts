import { randomInt } from 'node:crypto';

import { USER_CODE_ALPHABET, USER_CODE_LENGTH } from '@sp/config/game-api';

/** Activating a game on a device: what the player types, and what the person approving sees. */

/** The page on which a person approves a device. A game shows its address (`verification_uri`). */
export const ACTIVATE_PATH = '/activate';

/** Where the website shows the licence agreement (EULA) that a game has the player accept. */
export const GAME_LICENCE_PATH = '/terms/game-licence';

/** A new user code (plan 8.2, design Appendix B 6): each letter is as likely as any other. */
export const newUserCode = (): string =>
  Array.from({ length: USER_CODE_LENGTH }, () =>
    USER_CODE_ALPHABET.charAt(randomInt(USER_CODE_ALPHABET.length)),
  ).join('');

const USER_CODE = new RegExp(`^[${USER_CODE_ALPHABET}]{${USER_CODE_LENGTH}}$`);

/**
 * The user code in what a person typed, or null when it cannot be one. Capitals, spaces and the
 * hyphen of `WDJB-MJHT` do not matter.
 */
export function readUserCode(typed: string): string | null {
  // Longer than any way to write a code; not worth looking at.
  if (typed.length > 64) return null;
  const code = typed.replace(/[\s\p{Pd}]/gu, '').toUpperCase();
  return USER_CODE.test(code) ? code : null;
}

const DEVICE_NAME_LENGTH = 100;

/**
 * The name a device gave itself, safe to show to the person who decides about it. It comes from
 * whoever runs the game, so it loses what could hide or reorder the text around it: control and
 * format characters (line breaks, direction marks, zero-width characters, half a character), blank
 * letters, and long runs of spaces. A name with nothing left is called after its platform.
 */
export function cleanDeviceName(name: string, platform: 'windows' | 'macos'): string {
  const clean = name
    // Spaces first, so that words on two lines stay two words.
    .replace(/[\s\p{Z}]+/gu, ' ')
    .replace(/[\p{C}\u115f\u1160\u2800\u3164\uffa0]/gu, '')
    .replace(/ {2,}/g, ' ')
    .trim();
  const cut = Array.from(clean).slice(0, DEVICE_NAME_LENGTH).join('').trim();
  return cut || (platform === 'windows' ? 'Windows PC' : 'Mac');
}
