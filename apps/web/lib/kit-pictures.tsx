import { freeCopies, listStoreGames, type RateLimiter, type SessionStore } from '@sp/db';
import type postgres from 'postgres';

import { CodeCard, PanelArt } from '../dashboard-ui/kit-art';
import { assetData } from './assets';
import { currentCreator, hasDashboard } from './creator';
import { webRateLimiter, webSessionStore, webSql } from './db';
import { errorResponse } from './http';
import { isKitPicture, KIT_PICTURES, kitPictureFile } from './kit-files';
import { drawPicture } from './preview';
import { tooManyTries } from './too-many';

export interface KitPictureDeps {
  sql: postgres.Sql;
  sessions: SessionStore;
  limiter: RateLimiter;
  /** A file of the public bucket as a `data:` address. */
  read?: (file: string) => Promise<string | null>;
}

/** GET: a picture of the signed-in creator's kit, drawn when it is asked for. */
export function kitPictureRoute(
  getDeps: () => KitPictureDeps = () => ({
    sql: webSql(),
    sessions: webSessionStore(),
    limiter: webRateLimiter(),
  }),
) {
  return async (
    request: Request,
    { params }: { params: Promise<{ game: string; picture: string }> },
  ): Promise<Response> => {
    const { sql, sessions, limiter, read = assetData } = getDeps();
    const creator = await currentCreator(request.headers, { sql, sessions });
    if (!creator || !hasDashboard(creator)) {
      return errorResponse(request, 401, 'signed_out', 'You’re signed out. Sign in again.');
    }
    const { game: slug, picture } = await params;
    const game = (await listStoreGames(sql)).find((sold) => sold.slug === slug);
    if (!game || !isKitPicture(picture)) {
      return errorResponse(request, 404, 'not_found', 'There is no such picture.');
    }
    const { creatorId, code } = creator;
    const limit = await limiter.check('kit.picture', { ip: null, account: creatorId });
    if (!limit.allowed) {
      return errorResponse(request, 429, 'rate_limited', tooManyTries(limit.retryAfterSeconds));
    }
    const freeCopy = (await freeCopies(sql, creatorId)).has(slug);
    const file = picture === 'panel' ? game.capsule?.file : undefined;
    const capsule = file === undefined ? null : await read(file);
    const png = await drawPicture(
      picture === 'panel' ? (
        <PanelArt game={game} code={code} freeCopy={freeCopy} capsule={capsule} />
      ) : (
        <CodeCard code={code} freeCopy={freeCopy} />
      ),
      KIT_PICTURES[picture],
    );
    // One that had to do without its capsule is asked for again soon.
    const whole = file === undefined || capsule !== null;
    const { file: name } = kitPictureFile(picture, slug, code, freeCopy);
    return new Response(png, {
      headers: {
        'Content-Type': 'image/png',
        'Content-Disposition': `attachment; filename="${name}"`,
        'Cache-Control': `private, max-age=${whole ? 3600 : 60}`,
      },
    });
  };
}
