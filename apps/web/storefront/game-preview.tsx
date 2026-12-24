import type { StoreGamePage } from '@sp/db';

import { PREVIEW_COLORS, previewAccent, PreviewFrame } from '../lib/preview';

/**
 * What a link to a game's page previews with (design 12.5): its name on a rule in its own colour,
 * its pitch, and its capsule once there is one.
 */
export function GamePreview({
  game,
  capsule,
}: {
  game: Pick<StoreGamePage, 'slug' | 'title' | 'pitch'>;
  /** The 3:4 capsule as a `data:` address. */
  capsule: string | null;
}) {
  const accent = previewAccent(game.slug);
  const long = game.title.length > (capsule ? 14 : 20);
  const size = capsule ? (long ? 64 : 84) : long ? 84 : 116;
  return (
    <PreviewFrame accent={accent} picture={capsule}>
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start' }}>
        <div
          style={{
            display: 'flex',
            paddingBottom: 20,
            fontSize: size,
            fontWeight: 700,
            lineHeight: 1.06,
            letterSpacing: '-0.02em',
            borderBottom: `4px solid ${accent ?? PREVIEW_COLORS.border}`,
          }}
        >
          {game.title}
        </div>
        <div
          style={{
            display: 'flex',
            marginTop: 28,
            maxWidth: 920,
            color: PREVIEW_COLORS['text-2'],
            fontSize: capsule ? 32 : 38,
            lineHeight: 1.35,
            textWrap: 'balance',
          }}
        >
          {game.pitch}
        </div>
      </div>
    </PreviewFrame>
  );
}
