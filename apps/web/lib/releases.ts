import {
  endOwnReleaseToken,
  findRelease,
  issueReleaseToken,
  listReleases,
  publishRelease,
  readReleaseToken,
  registerRelease,
  type PublishResult,
  type RegisterResult,
} from '@sp/db';
import {
  checkStoredManifest,
  isBuildObjectKey,
  loadReleaseKeys,
  readReleaseRegistration,
  verifyManifest,
  type ManifestRefusal,
  type RegisteredRelease,
  type ReleaseKeys,
  type ReleaseListing,
} from '@sp/domain/game';
import { z } from 'zod';

import { parse, plainText, webConsoleDeps, withConsole, type ConsoleDeps } from './console';
import { webEnvironment } from './env';
import { errorResponse, readJsonBody } from './http';
import { withRateLimit } from './rate-limit';
import { refusalWords, type ReleaseRefusal } from './release-view';

/**
 * Registering releases from `release-cli` (plan 8.4), and publishing them. The rest of the console
 * takes a founder's passkey session, which a terminal cannot have. So a founder makes a release
 * token here, with a reason, and pastes it into the command. The two release routes take that token
 * and never the session cookie; every other route takes the session and never the token. A
 * registration must also carry a manifest that the offline release key signed, and nothing
 * registered reaches a player before a founder publishes it in the console.
 */

export interface ReleaseDeps extends ConsoleDeps {
  /** The company's release keys, to check a manifest against. */
  keys: ReleaseKeys;
}

/**
 * The company's release keys (`packages/config/signing-keys.json`). Only a server of the UI checks
 * may bring one of its own, which it made up for the run.
 */
export function readReleaseKeys(
  appEnv: string,
  ownKeys: string | undefined = process.env.E2E_RELEASE_KEYS,
): ReleaseKeys {
  return ownKeys && (appEnv === 'development' || appEnv === 'test')
    ? loadReleaseKeys(JSON.parse(ownKeys))
    : loadReleaseKeys();
}

let keys: ReleaseKeys | undefined;

export const webReleaseKeys = (): ReleaseKeys =>
  (keys ??= readReleaseKeys(webEnvironment().APP_ENV));

const webReleaseDeps = (): ReleaseDeps => ({ ...webConsoleDeps(), keys: webReleaseKeys() });

const NO_STORE = { 'Cache-Control': 'no-store' };
/** A manifest is at most 64 KiB in base64, and its signature and key ID come with it. */
const REGISTRATION_BYTES = 131_072;

const listingQuery = z.object({
  game: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  platform: z.enum(['windows', 'macos']),
});

/** The token of `Authorization: Bearer <token>`, or null. */
const bearerToken = (request: Request): string | null =>
  /^Bearer +(\S+)$/i.exec(request.headers.get('authorization') ?? '')?.[1] ?? null;

/** Why a manifest was refused, to whoever is looking at the terminal. */
const MANIFEST_REFUSED: Record<ManifestRefusal, string> = {
  malformed: 'This is not a signed release manifest.',
  unknown_key:
    'The console does not know the key that signed this manifest. Games ship with the current and the next release key only.',
  bad_signature: 'The signature does not belong to this manifest.',
  wrong_target: 'The manifest is for something else.',
  expired: 'The manifest has already expired. Check the clock of the computer that signed it.',
  older_sequence: 'The manifest is older than the last one.',
};

const NOT_REGISTERED: Record<
  Exclude<RegisterResult['status'], 'registered'>,
  { status: number; message: string }
> = {
  unknown_game: { status: 404, message: 'There is no game by that name.' },
  sequence_taken: {
    status: 409,
    message: 'Another release was registered in the meantime. Sign this one again.',
  },
  version_taken: {
    status: 409,
    message: 'Players already have another build with this version. Give this one a new version.',
  },
};

/** Why `publishRelease` did not publish, by the words that the page has for it. */
function refusalOf(
  result: Exclude<PublishResult, { status: 'published' | 'not_found' | 'mended' }>,
): ReleaseRefusal {
  return result.status === 'not_verified' ? (result.failure ?? 'unchecked') : result.status;
}

/** The route handlers, for `app/console/api/release-token` and `app/console/api/releases`. */
export function releaseRoutes(getDeps: () => ReleaseDeps = webReleaseDeps) {
  const now = (deps: ReleaseDeps) => (deps.clock ?? (() => new Date()))();

  /** Runs a handler only for a live release token, whatever cookie the request has. */
  const withReleaseToken =
    (
      handler: (
        request: Request,
        deps: ReleaseDeps,
        by: { founderId: string; releaseTokenId: string; now: Date },
      ) => Promise<Response>,
    ) =>
    (request: Request): Promise<Response> => {
      const deps = getDeps();
      return withRateLimit<object>(
        'console.releases',
        async () => {
          const at = now(deps);
          const token = await readReleaseToken(deps.sql, bearerToken(request), at);
          if (!token) {
            return errorResponse(
              request,
              401,
              'release_token_refused',
              'This release token does not work any more. Make a new one in the console, under Account.',
              { 'WWW-Authenticate': 'Bearer' },
            );
          }
          return handler(request, deps, {
            founderId: token.founderId,
            releaseTokenId: token.id,
            now: at,
          });
        },
        { limiter: deps.limiter, env: deps.env },
      )(request, {});
    };

  return {
    /**
     * POST `{ reason }`: a release token for the signed-in founder, shown once and audited. It ends
     * the one they had.
     */
    makeToken: (request: Request) =>
      withConsole<object>(async (_request, _context, { founder }) => {
        const deps = getDeps();
        const body = await parse(request, z.object({ reason: plainText(500) }));
        if (!body.ok) return body.response;
        const { token, expiresAt } = await issueReleaseToken(deps.sql, {
          founderId: founder.userId,
          reason: body.value.reason,
          now: now(deps),
        });
        return Response.json(
          { token, expiresAt: expiresAt.toISOString() },
          { status: 201, headers: NO_STORE },
        );
      }, getDeps)(request, {}),

    /** POST: ends the founder's own release token. */
    endToken: (request: Request) =>
      withConsole<object>(async (_request, _context, { founder }) => {
        const deps = getDeps();
        const ended = await endOwnReleaseToken(deps.sql, {
          founderId: founder.userId,
          now: now(deps),
        });
        return Response.json({ ended }, { headers: NO_STORE });
      }, getDeps)(request, {}),

    /**
     * POST `{ reason, replaces }`: publishes a release to the channel its manifest names, audited
     * (plan 14.2). A required one and a rollback go the same way: their manifest says so. Refused
     * when a game would not take the manifest, and when players have something else by now than
     * `replaces`, the release that the founder was told they have.
     */
    publish: (request: Request, id: string) =>
      withConsole<object>(async (_request, _context, { founder }) => {
        const deps = getDeps();
        const body = await parse(
          request,
          z.object({ reason: plainText(500), replaces: z.uuid().nullable() }),
        );
        if (!body.ok) return body.response;
        const missing = () =>
          errorResponse(request, 404, 'not_found', 'There is no release by this ID.');

        const release = z.uuid().safeParse(id).success ? await findRelease(deps.sql, id) : null;
        if (!release) return missing();
        const refuse = (reason: ReleaseRefusal, mendedBy = release.mendedBy) =>
          errorResponse(request, 409, reason, refusalWords(reason, { ...release, mendedBy }));
        const at = now(deps);
        const { problem } = checkStoredManifest(release, deps.keys, at);
        if (problem) return refuse(problem);
        const result = await publishRelease(deps.sql, {
          releaseId: release.id,
          founderId: founder.userId,
          reason: body.value.reason,
          replaces: body.value.replaces,
          now: at,
        });
        if (result.status === 'not_found') return missing();
        if (result.status === 'mended') return refuse('mended', result.mendedBy);
        if (result.status !== 'published') return refuse(refusalOf(result));
        return Response.json(
          { publishedAt: result.at.toISOString(), repeated: result.repeated },
          { headers: NO_STORE },
        );
      }, getDeps)(request, {}),

    /** GET `?game=&platform=`: what is registered already, before another release is signed. */
    list: withReleaseToken(async (request, deps) => {
      const { searchParams } = new URL(request.url);
      const query = listingQuery.safeParse(Object.fromEntries(searchParams));
      if (!query.success) {
        return errorResponse(request, 400, 'invalid_request', 'Name a game and a platform.');
      }
      const listed = await listReleases(deps.sql, query.data);
      if (!listed)
        return errorResponse(request, 404, 'not_found', NOT_REGISTERED.unknown_game.message);
      const listing: ReleaseListing = {
        keyIds: deps.keys.signing.kids,
        releases: listed.map((release) => ({
          channel: release.channel,
          version: release.version,
          manifestSeq: release.manifestSeq,
          sha256: release.sha256,
          objectKey: release.objectKey,
          verifiedAt: release.verifiedAt?.toISOString() ?? null,
          failure:
            release.failure ??
            // So that `release-cli` sends the file again.
            (release.fileProblem === 'changed' ? null : release.fileProblem),
          publishedAt: release.publishedAt?.toISOString() ?? null,
          signed: {
            payload_b64: release.manifest.toString('base64'),
            sig_b64: release.signature.toString('base64'),
            key_id: release.keyId,
          },
        })),
      };
      return Response.json(listing, { headers: NO_STORE });
    }),

    /** POST `ReleaseRegistration`: adds a signed release, unverified and unpublished; audited. */
    register: withReleaseToken(async (request, deps, by) => {
      const body = await readJsonBody(request, REGISTRATION_BYTES);
      if (!body.ok) return body.response;
      const registration = readReleaseRegistration(body.value);
      if (!registration) {
        return errorResponse(request, 400, 'invalid_request', 'The request is malformed.');
      }
      const { signed, objectKey } = registration;
      const refuse = (reason: ManifestRefusal) =>
        errorResponse(request, 400, 'manifest_refused', MANIFEST_REFUSED[reason]);
      const verdict = verifyManifest(signed, deps.keys.signing);
      if (!verdict.ok) return refuse(verdict.reason);
      const { manifest } = verdict;
      if (Date.parse(manifest.expires_at) <= by.now.getTime()) return refuse('expired');
      if (!isBuildObjectKey(manifest, objectKey)) {
        return errorResponse(
          request,
          400,
          'invalid_request',
          'The build is not stored where its manifest says.',
        );
      }
      const result = await registerRelease(
        deps.sql,
        {
          game: manifest.game,
          platform: manifest.platform,
          channel: manifest.channel,
          version: manifest.version,
          manifestSeq: manifest.manifest_seq,
          required: manifest.required,
          minSupported: manifest.min_supported,
          sizeBytes: manifest.size,
          sha256: manifest.sha256,
          objectKey,
          manifest: Buffer.from(signed.payload_b64, 'base64'),
          signature: Buffer.from(signed.sig_b64, 'base64'),
          keyId: signed.key_id,
        },
        by,
      );
      if (result.status !== 'registered') {
        const { status, message } = NOT_REGISTERED[result.status];
        const code = result.status === 'unknown_game' ? 'not_found' : result.status;
        return errorResponse(request, status, code, message);
      }
      const answer: RegisteredRelease = { id: result.id, repeated: result.repeated };
      return Response.json(answer, { status: result.repeated ? 200 : 201, headers: NO_STORE });
    }),
  };
}
