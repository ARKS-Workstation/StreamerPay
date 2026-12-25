import { disclosureLine } from '@sp/domain';
import { fonts, layers } from '@sp/ui/tokens';

import { KIT_PICTURES } from '../lib/kit-files';
import {
  codeSize,
  drawableText,
  PREVIEW_COLORS,
  previewAccent,
  previewWash,
  translucent,
} from '../lib/preview';

/**
 * The pictures of a streamer's kit (plan 9.9; design 7.3 "Kit assets"), drawn as our link previews
 * are. Both say who earns, beside the code and in letters that people can read (Creator Terms 19.3,
 * 19.6, 23.2), and neither has a price or a discount: they stay where they are for years.
 */
export interface KitArtFor {
  game: { slug: string; title: string };
  code: string;
  /** The streamer plays a copy that we gave them, which they say too (Creator Terms 19.4). */
  freeCopy: boolean;
}

const { panel, card } = KIT_PICTURES;

/** The part of the panel that is the game's capsule, whose own shape is 3:4. */
const ART_HEIGHT = 180;
const CAPSULE_HEIGHT = Math.round((panel.width * 4) / 3);
const PANEL_PADDING = 16;

const CARD_PADDING = 40;
/** "Code" before the code on the card, with the space after it. */
const CARD_LABEL = 120;

/** The code in the letters of its own, as large as `width` lets it be. */
function Code({ code, width, most }: { code: string; width: number; most: number }) {
  return (
    <div
      style={{
        display: 'flex',
        color: PREVIEW_COLORS.accent,
        fontFamily: fonts.mono.family,
        fontSize: codeSize(code, width, most),
        fontWeight: 500,
        lineHeight: 1.2,
        letterSpacing: '0.04em',
      }}
    >
      {code}
    </div>
  );
}

/** A Twitch panel for one game: a part of its capsule, its name, the code, and who earns. */
export function PanelArt({
  game,
  code,
  freeCopy,
  capsule,
}: KitArtFor & {
  /** The game's 3:4 capsule as a `data:` address; a wash in its colour until there is one. */
  capsule: string | null;
}) {
  const accent = previewAccent(game.slug);
  return (
    <div
      style={{
        width: '100%',
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        backgroundColor: PREVIEW_COLORS.bg,
        color: PREVIEW_COLORS.text,
        fontFamily: fonts.sans.family,
      }}
    >
      <div
        style={{
          position: 'relative',
          display: 'flex',
          width: panel.width,
          height: ART_HEIGHT,
          overflow: 'hidden',
          borderBottom: `4px solid ${accent ?? PREVIEW_COLORS.border}`,
          ...(accent ? { backgroundImage: previewWash(accent) } : {}),
        }}
      >
        {capsule ? (
          <picture style={{ display: 'flex' }}>
            <img
              src={capsule}
              alt=""
              width={panel.width}
              height={CAPSULE_HEIGHT}
              style={{
                position: 'absolute',
                // A little above its middle, where a capsule has what it is about.
                top: -Math.round((CAPSULE_HEIGHT - ART_HEIGHT) * 0.35),
                left: 0,
                objectFit: 'cover',
              }}
            />
          </picture>
        ) : null}
      </div>
      <div
        style={{
          flex: 1,
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'space-between',
          padding: PANEL_PADDING,
        }}
      >
        <div
          style={{
            display: 'block',
            fontSize: 22,
            fontWeight: 700,
            lineHeight: 1.18,
            letterSpacing: '-0.01em',
            wordBreak: 'break-word',
            lineClamp: 2,
          }}
        >
          {drawableText(game.title) ?? game.slug}
        </div>
        <div style={{ display: 'flex', flexDirection: 'column' }}>
          <div style={{ display: 'flex', color: PREVIEW_COLORS['text-2'], fontSize: 16 }}>
            Use code
          </div>
          <Code code={code} width={panel.width - 2 * PANEL_PADDING} most={32} />
        </div>
        <div
          style={{
            display: 'block',
            color: PREVIEW_COLORS['text-2'],
            fontSize: 15,
            lineHeight: 1.33,
            textWrap: 'balance',
          }}
        >
          {disclosureLine(freeCopy)}
        </div>
      </div>
    </div>
  );
}

/** A card to lay over a Short, where nobody can click a link: the code, and who earns. */
export function CodeCard({ code, freeCopy }: Omit<KitArtFor, 'game'>) {
  return (
    <div
      style={{
        width: '100%',
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'center',
        padding: `0 ${CARD_PADDING}px`,
        borderRadius: 24,
        backgroundColor: translucent(
          layers.dark.overlayPanel.color,
          layers.dark.overlayPanel.alpha,
        ),
        color: PREVIEW_COLORS['text-2'],
        fontFamily: fonts.sans.family,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center' }}>
        <div style={{ display: 'flex', width: CARD_LABEL, fontSize: 44, fontWeight: 700 }}>
          Code
        </div>
        <Code code={code} width={card.width - 2 * CARD_PADDING - CARD_LABEL} most={88} />
      </div>
      <div
        style={{
          display: 'block',
          marginTop: 8,
          fontSize: 34,
          lineHeight: 1.2,
          textWrap: 'balance',
        }}
      >
        {disclosureLine(freeCopy)}
      </div>
    </div>
  );
}
