import { fonts } from '@sp/ui/tokens';

import { PREVIEW_COLORS, PreviewFrame } from '../lib/preview';

/** The streamer's picture: beside the name when a capsule has the right side, else in its place. */
const FACE = { beside: 120, alone: 300 } as const;
/** How wide the words may be in each case, of the frame's 1056. */
const WIDTH = { beside: 636, alone: 676 } as const;
const GAP = 28;

/** How wide a letter of the mono family is, with a creator code's tracking (design 4.3). */
const CODE_LETTER = 0.64;
const CODE_PADDING = 28;
const CODE_EDGE = 2;

/** Their channel's picture in a circle, or the first letter of the name, as on the page itself. */
function Face({ name, picture, size }: { name: string; picture: string | null; size: number }) {
  if (picture) {
    return (
      <picture style={{ display: 'flex' }}>
        <img
          src={picture}
          alt=""
          width={size}
          height={size}
          style={{ borderRadius: size / 2, objectFit: 'cover' }}
        />
      </picture>
    );
  }
  return (
    <div
      style={{
        width: size,
        height: size,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        borderRadius: size / 2,
        backgroundColor: PREVIEW_COLORS['surface-3'],
        color: PREVIEW_COLORS['text-2'],
        fontSize: size * 0.45,
        fontWeight: 700,
      }}
    >
      {Array.from(name)[0]?.toUpperCase()}
    </div>
  );
}

/**
 * What a link to a streamer's page previews with (design 12.5): their name and picture, their
 * code in JetBrains Mono, as large as it fits, and what it does for whom. The right side is a
 * game's capsule once there is one, and the streamer until then.
 */
export function CreatorPreview({
  name,
  code,
  off,
  avatar,
  capsule,
}: {
  /** Something our fonts can draw (`drawableText`). */
  name: string;
  code: string;
  /** What the code takes off: "10%". */
  off: string;
  /** Their channel's picture, as a `data:` address. */
  avatar: string | null;
  /** A 3:4 capsule, as a `data:` address. */
  capsule: string | null;
}) {
  const place = capsule ? 'beside' : 'alone';
  const width = WIDTH[place];
  const nameWidth = capsule ? width - FACE.beside - GAP : width;
  const nameSize = name.length > (capsule ? 11 : 17) ? (capsule ? 42 : 54) : 72;
  const codeRoom = width - 2 * (CODE_PADDING + CODE_EDGE);
  const codeSize = Math.min(84, Math.floor(codeRoom / (code.length * CODE_LETTER)));
  return (
    <PreviewFrame accent={null} picture={capsule}>
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'flex-start',
          maxWidth: width,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center' }}>
          {capsule ? (
            <div style={{ display: 'flex', marginRight: GAP }}>
              <Face name={name} picture={avatar} size={FACE.beside} />
            </div>
          ) : null}
          <div
            style={{
              display: 'block',
              maxWidth: nameWidth,
              fontSize: nameSize,
              fontWeight: 700,
              lineHeight: 1.1,
              letterSpacing: '-0.02em',
              // A channel's name may be a hundred characters, and one long word.
              wordBreak: 'break-word',
              lineClamp: 2,
            }}
          >
            {name}
          </div>
        </div>
        <div
          style={{
            display: 'flex',
            marginTop: 36,
            padding: `14px ${CODE_PADDING}px`,
            backgroundColor: PREVIEW_COLORS['surface-2'],
            border: `${CODE_EDGE}px solid ${PREVIEW_COLORS['border-strong']}`,
            borderRadius: 20,
            fontFamily: fonts.mono.family,
            fontSize: codeSize,
            fontWeight: 500,
            lineHeight: 1.2,
            letterSpacing: '0.04em',
          }}
        >
          {code}
        </div>
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            marginTop: 24,
            color: PREVIEW_COLORS['text-2'],
            fontSize: 32,
            lineHeight: 1.35,
          }}
        >
          <div style={{ display: 'flex' }}>{`${off} off any of our games.`}</div>
          <div style={{ display: 'flex' }}>They earn a commission when you buy.</div>
        </div>
      </div>
      {capsule ? null : (
        <div
          style={{ position: 'absolute', top: (486 - FACE.alone) / 2, right: 24, display: 'flex' }}
        >
          <Face name={name} picture={avatar} size={FACE.alone} />
        </div>
      )}
    </PreviewFrame>
  );
}
