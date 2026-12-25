import type { SignedManifest } from '@sp/api-contract';
import {
  currentRelease,
  followsChannel,
  giveDownload,
  type BuildStore,
  type CurrentRelease,
} from '@sp/db';

import { gameError } from './errors';
import type { GameApi } from './scope';

export interface ReleaseOptions {
  /** The `builds` bucket, with a key that can only read; null until there is one. */
  builds: BuildStore | null;
  clock?: () => Date;
}

/** What a game learns of its releases, and how it gets the next one (plan 6.5, 8.2, 8.4). */
export function releaseOperations({ builds, clock = () => new Date() }: ReleaseOptions) {
  return (api: GameApi): void => {
    api.on('getManifest', {
      handle: async ({ db, licence, params: { game }, query: { platform, channel } }) => {
        if (!(await followsChannel(db, licence, channel))) return gameError('wrong_licence_kind');
        const release = await currentRelease(db, { game, platform, channel });
        return release ? signedManifest(release) : gameError('release_not_found');
      },
    });

    api.on('createDownload', {
      handle: async ({ db, licence: { entitlementId }, body: { platform, channel, version } }) => {
        const wanted = { entitlementId, platform, channel, version };
        const result = await giveDownload(db, builds, wanted, clock());
        switch (result.status) {
          case 'given': {
            const { url, expiresAt, fileName, sizeBytes, sha256 } = result.download;
            return {
              url,
              expires_at: expiresAt.toISOString(),
              file_name: fileName,
              size: sizeBytes,
              sha256,
            };
          }
          case 'no_licence':
          case 'ended':
            return gameError('licence_ended');
          case 'suspended':
            return gameError('licence_suspended');
          case 'wrong_kind':
            return gameError('wrong_licence_kind');
          case 'no_release':
            return gameError('release_not_found');
          case 'rate_limited':
            return gameError('rate_limited', { retryAfterSeconds: result.retryAfterSeconds });
        }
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
