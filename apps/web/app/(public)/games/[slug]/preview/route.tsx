import { assetData } from '../../../../../lib/assets';
import { errorResponse } from '../../../../../lib/http';
import { previewResponse } from '../../../../../lib/preview';
import { soldGame } from '../../../../../lib/store';
import { GamePreview } from '../../../../../storefront/game-preview';

/** GET: the picture a link to a game's page previews with (design 12.5), 1200 by 630. */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ slug: string }> },
): Promise<Response> {
  const sold = await soldGame((await params).slug);
  if (!sold) return errorResponse(request, 404, 'not_found', 'There is no such game.');
  const { slug, title, pitch, capsule } = sold.game;
  return previewResponse({ slug, title, pitch, capsule }, async () => {
    const picture = capsule && (await assetData(capsule.file));
    return {
      element: <GamePreview game={{ slug, title, pitch }} capsule={picture} />,
      whole: !capsule || picture !== null,
    };
  });
}
