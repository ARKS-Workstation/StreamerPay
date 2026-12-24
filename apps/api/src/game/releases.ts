import type { SignedManifest } from '@sp/api-contract';
import { currentRelease, mayFollow, type CurrentRelease } from '@sp/db';

import { gameError } from './errors';
import type { GameApi } from './scope';

/** What a game learns of its releases (plan 8.2, 8.4). */
export function releaseOperations() {
  return (api: GameApi): void => {
    api.on('getManifest', {
      handle: async ({ db, licence, params: { game }, query: { platform, channel } }) => {
        if (!mayFollow(licence.kind, channel)) return gameError('wrong_licence_kind');
        const release = await currentRelease(db, { game, platform, channel });
        return release ? signedManifest(release) : gameError('release_not_found');
      },
    });
  };
}

/** The very bytes that the company's offline key signed. */
const signedManifest = (release: CurrentRelease): SignedManifest => ({
  payload_b64: release.manifest.toString('base64'),
  sig_b64: release.signature.toString('base64'),
  key_id: release.keyId,
});
