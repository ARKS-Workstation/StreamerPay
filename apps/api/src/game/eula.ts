import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type { Eula } from '@sp/api-contract';
import { GAME_LICENCE_PATH } from '@sp/domain';

import type { ApiError } from '../errors';
import { gameError } from './errors';

/**
 * The licence agreement (EULA) in force: the version at the head of `content/legal/eula.md`, which
 * the website shows (plan 8.1). Read once, when the api starts.
 */
export function currentEula(publicOrigin: string, text: string = readEula()): Eula {
  const [, head = ''] = /^---\r?\n(.*?)\r?\n---\r?\n/s.exec(text) ?? [];
  const [, version] = /^version: (['"]?)([A-Za-z0-9_.-]{1,64})\1\r?$/m.exec(head)?.slice(1) ?? [];
  if (!version) throw new Error('content/legal/eula.md does not say its version');
  return { version, url: new URL(GAME_LICENCE_PATH, publicOrigin).href };
}

/** From the repository the api runs in: as source, or as its bundle, which is less deep. */
function readEula(): string {
  for (let folder = import.meta.dirname; ; folder = dirname(folder)) {
    const file = join(folder, 'content', 'legal', 'eula.md');
    if (existsSync(file)) return readFileSync(file, 'utf8');
    if (dirname(folder) === folder) throw new Error('content/legal/eula.md is not with the api');
  }
}

/**
 * Why the version a game sent gives no licence, or null when it is the one in force. The game hears
 * it on its first poll, before anybody has approved a device that then cannot play.
 */
export function notAgreed(version: string | undefined, eula: Eula): ApiError | null {
  if (version === undefined) return gameError('eula_required');
  return version === eula.version ? null : gameError('eula_outdated');
}
