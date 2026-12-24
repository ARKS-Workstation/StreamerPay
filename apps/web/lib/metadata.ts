import type { Metadata } from 'next';

import { webPublicOrigin } from './env';

/** The head of a page only its reader sees: its name, and not in any search result. */
export const privatePageMetadata = (title: string): Metadata => ({
  title: `${title} · StreamerPay`,
  robots: { index: false, follow: false },
});

/** The size every link preview picture is drawn at (`next/og`). */
export const PREVIEW_SIZE = { width: 1200, height: 630 } as const;

/**
 * The head of a page people share: its title and description, its picture, and one canonical
 * address without a code or tag, however the visitor got there, so search engines and link
 * previews know a streamer's link and the plain page as the same page (plan 9.1 P13).
 */
export function sharedPageMetadata({
  title,
  description,
  path,
  picture,
}: {
  title: string;
  description: string;
  /** The page's clean address on our site. */
  path: string;
  picture?: { path: string; alt: string };
}): Metadata {
  const images = picture ? [{ url: picture.path, alt: picture.alt, ...PREVIEW_SIZE }] : [];
  return {
    metadataBase: new URL(webPublicOrigin()),
    title: `${title} · StreamerPay`,
    description,
    alternates: { canonical: path },
    openGraph: { type: 'website', siteName: 'StreamerPay', title, description, url: path, images },
    twitter: { card: picture ? 'summary_large_image' : 'summary', title, description, images },
  };
}
