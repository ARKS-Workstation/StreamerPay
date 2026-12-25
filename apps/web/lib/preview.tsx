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

/** How wide a letter of the mono family is in its size, with a creator code's tracking (4.3). */
const CODE_LETTER = 0.64;

/** The size at which a code fills `width` pixels, and no more than `most`. */
export const codeSize = (code: string, width: number, most: number): number =>
  Math.min(most, Math.floor(width / (code.length * CODE_LETTER)));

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

/** The writing our fonts have: Latin, Vietnamese's too, and the usual punctuation. */
const DRAWN =
  /^[\u0020-\u007E\u00A0-\u00AC\u00AE-\u0131\u0134-\u0148\u014A-\u017E\u01A0\u01A1\u01AF\u01B0\u1E80-\u1E85\u1E9E\u1EA0-\u1EF9\u2013\u2014\u2018-\u201A\u201C-\u201E\u2020-\u2022\u2026\u2122]+$/u;

/** Emoji and other signs, with what joins and colours them: a name reads without them. */
const SIGNS = /[\p{S}\p{Cf}\p{Me}\p{Variation_Selector}]/gu;

/**
 * `text` as our fonts can draw it: without the signs they lack, and with plain letters for
 * styled ones ("𝓜𝓪𝔂𝓪"). Null when it has other letters they lack: the drawing would fetch them
 * from another company's servers, which our server has no business asking.
 */
export function drawableText(text: string): string | null {
  const plain = Array.from(text, (letter) =>
    DRAWN.test(letter) ? letter : letter.normalize('NFKC').replace(SIGNS, ''),
  );
  const name = plain.join('').replace(/\s+/gu, ' ').trim();
  return DRAWN.test(name) ? name : null;
}

/** `color` at `alpha`, as an eight-digit hex: the drawing knows no `color-mix`. */
export const translucent = (color: Hex, alpha: number): string =>
  `${color}${Math.round(alpha * 255)
    .toString(16)
    .padStart(2, '0')}`;

/** A game's own colour on the dark theme, or none for a game without one. */
export const previewAccent = (slug: string): Hex | null =>
  slug in games ? games[slug as GameSlug].dark : null;

/** The wash in a game's colour that comes from the top of whatever it is on (design 3.3). */
export const previewWash = (accent: Hex): string =>
  `radial-gradient(ellipse 80% 100% at 50% 0%, ${translucent(accent, gameWashPeak * 2)}, ${translucent(accent, 0)})`;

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
        ...(accent ? { backgroundImage: previewWash(accent) } : {}),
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

/** Draws a picture as a PNG, transparent where nothing is drawn. */
export async function drawPicture(
  element: ReactElement,
  size: { width: number; height: number },
): Promise<ArrayBuffer> {
  const response = new ImageResponse(element, { ...size, fonts: await loadFaces() });
  return response.arrayBuffer();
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
      return { png: await drawPicture(element, PREVIEW_SIZE), whole };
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
