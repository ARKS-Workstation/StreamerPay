import { terms } from '@sp/config';
import { listStoreGames } from '@sp/db';
import { formatShare } from '@sp/emails';

import { assetData } from '../../../../../lib/assets';
import { avatarData } from '../../../../../lib/avatar';
import { creatorAt } from '../../../../../lib/creator-page';
import { webSql } from '../../../../../lib/db';
import { errorResponse } from '../../../../../lib/http';
import { drawableText, previewResponse } from '../../../../../lib/preview';
import { withRateLimit } from '../../../../../lib/rate-limit';
import { CreatorPreview } from '../../../../../storefront/creator-preview';

async function preview(
  request: Request,
  { params }: { params: Promise<{ handle: string }> },
): Promise<Response> {
  const creator = await creatorAt((await params).handle);
  if (!creator) return errorResponse(request, 404, 'not_found', 'There is no such page.');
  const { handle, code, avatarUrl } = creator;
  const name = drawableText(creator.name) ?? handle;
  const off = formatShare(terms.code_discount_bps);
  const games = await listStoreGames(webSql());
  const capsule = games.find((game) => game.capsule !== null)?.capsule?.file ?? null;
  return previewResponse({ page: 'creator', name, code, off, avatarUrl, capsule }, async () => {
    const [avatar, picture] = await Promise.all([
      avatarData(avatarUrl),
      capsule && assetData(capsule),
    ]);
    return {
      element: (
        <CreatorPreview
          name={name}
          code={code}
          off={off}
          avatar={avatar.data}
          capsule={picture || null}
        />
      ),
      whole: avatar.loaded && (!capsule || picture !== null),
    };
  });
}

/** GET: the picture a link to a streamer's page previews with (design 12.5), 1200 by 630. */
export const GET = withRateLimit('creator.preview', preview);
