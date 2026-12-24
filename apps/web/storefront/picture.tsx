import type { GamePicture } from '@sp/db';
import { getImageProps } from 'next/image';

import { assetUrl } from '../lib/assets';

/**
 * A game's picture from the `assets` bucket (design 5.6), sized for the screen and served from our
 * own image address as AVIF or WebP; nothing while there is no bucket. `next/image` writes a
 * `style` attribute, which the page's policy refuses, so its attributes are used without it and
 * the picture is placed by `className`.
 */
export function Picture({
  picture,
  width,
  height,
  sizes,
  first = false,
  className,
}: {
  picture: GamePicture;
  /** The file's own size, which keeps its space free until it loads. */
  width: number;
  height: number;
  sizes: string;
  /** The page's largest picture, wanted at once; the others load as they come into view. */
  first?: boolean;
  className?: string | undefined;
}) {
  const src = assetUrl(picture.file);
  if (!src) return null;
  const {
    props: { style: _style, ...attributes },
  } = getImageProps({
    src,
    alt: picture.alt,
    width,
    height,
    sizes,
    ...(first ? { loading: 'eager', fetchPriority: 'high' } : {}),
  });
  return (
    <picture className="sp-contents">
      <img {...attributes} alt={picture.alt} className={className} />
    </picture>
  );
}
