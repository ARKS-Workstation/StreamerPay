import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { fonts, games, gameWashPeak, themeColors, type GameSlug, type Hex } from '@sp/ui/tokens';
import { ImageResponse } from 'next/og';
import type { ReactElement, ReactNode } from 'react';

import { PREVIEW_SIZE } from './metadata';

/**
 * The pictures a link previews with (design 12.5), drawn with `next/og` in the dark theme's
 * colours and our own fonts. The server runs in `apps/web`, so the TTF copies the drawing needs
 * (`packages/ui/fonts`) are two folders up.
 */
const FONTS = join(process.cwd(), '..', '..', 'packages', 'ui', 'fonts');

export const PREVIEW_COLORS = themeColors('dark');

const FACES = [
  { name: fonts.sans.family, file: 'FamiljenGrotesk-400.ttf', weight: 400 },
  { name: fonts.sans.family, file: 'FamiljenGrotesk-700.ttf', weight: 700 },
  { name: fonts.mono.family, file: 'JetBrainsMono-500.ttf', weight: 500 },
] as const;

let faces: Promise<{ name: string; data: Buffer; weight: 400 | 500 | 700 }[]> | undefined;

function loadFaces() {
  faces ??= Promise.all(
    FACES.map(async ({ name, file, weight }) => ({
      name,
      weight,
      data: await readFile(join(FONTS, file)),
    })),
  );
  return faces;
}

/** `color` at `alpha`, as an eight-digit hex: the drawing knows no `color-mix`. */
const translucent = (color: Hex, alpha: number): string =>
  `${color}${Math.round(alpha * 255)
    .toString(16)
    .padStart(2, '0')}`;

/** A game's own colour on the dark theme, or none for a game without one. */
export const previewAccent = (slug: string): Hex | null =>
  slug in games ? games[slug as GameSlug].dark : null;

/**
 * The frame every preview shares: Natt, a wash in the game's colour, our wordmark at the foot, and
 * on the right a 3:4 picture when there is one.
 */
export function PreviewFrame({
  accent,
  picture = null,
  children,
}: {
  accent: Hex | null;
  /** A `data:` address: the drawing fetches nothing itself. */
  picture?: string | null;
  children: ReactNode;
}) {
  return (
    <div
      style={{
        width: '100%',
        height: '100%',
        display: 'flex',
        padding: 72,
        color: PREVIEW_COLORS.text,
        backgroundColor: PREVIEW_COLORS.bg,
        ...(accent
          ? {
              backgroundImage: `radial-gradient(ellipse 80% 100% at 50% 0%, ${translucent(accent, gameWashPeak * 2)}, ${translucent(accent, 0)})`,
            }
          : {}),
        fontFamily: fonts.sans.family,
      }}
    >
      <div
        style={{
          flex: 1,
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'space-between',
        }}
      >
        {children}
        <div style={{ display: 'flex', alignItems: 'center', fontSize: 32, fontWeight: 700 }}>
          <div
            style={{
              width: 22,
              height: 22,
              marginRight: 12,
              backgroundColor: PREVIEW_COLORS.accent,
            }}
          />
          StreamerPay
        </div>
      </div>
      {picture ? (
        <picture style={{ display: 'flex', marginLeft: 56 }}>
          <img
            src={picture}
            alt=""
            width={364}
            height={486}
            style={{ borderRadius: 20, objectFit: 'cover' }}
          />
        </picture>
      ) : null}
    </div>
  );
}

/** How many drawn pictures are kept: a link shared widely is asked for many times over. */
const MOST_KEPT = 100;
const drawn = new Map<string, Promise<Drawn>>();

interface Drawn {
  png: ArrayBuffer;
  whole: boolean;
}

/**
 * The picture for `shows`, everything it says, drawn once and kept: the same page is asked for by
 * every app its link is pasted into. A renamed game says something else, so it is drawn again. One
 * drawn without a part that did not load (`whole` false) is sent but not kept.
 */
export async function previewResponse(
  shows: Readonly<Record<string, unknown>>,
  draw: () => Promise<{ element: ReactElement; whole: boolean }>,
): Promise<Response> {
  const key = JSON.stringify(shows);
  let picture = drawn.get(key);
  if (!picture) {
    picture = (async () => {
      const { element, whole } = await draw();
      const response = new ImageResponse(element, { ...PREVIEW_SIZE, fonts: await loadFaces() });
      return { png: await response.arrayBuffer(), whole };
    })();
    const [oldest] = drawn.keys();
    if (drawn.size >= MOST_KEPT && oldest !== undefined) drawn.delete(oldest);
    drawn.set(key, picture);
    picture.then(
      ({ whole }) => whole || drawn.delete(key),
      () => drawn.delete(key),
    );
  }
  const { png, whole } = await picture;
  return new Response(png, {
    headers: {
      'Content-Type': 'image/png',
      'Cache-Control': `public, max-age=${whole ? 3600 : 60}`,
    },
  });
}
