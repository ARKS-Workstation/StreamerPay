import { gamePath, gamePreviewPath, storeLinks } from '@sp/domain';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';

import { sharedPageMetadata } from '../../../../lib/metadata';
import { soldGame } from '../../../../lib/store';
import { GamePage } from '../../../../storefront/game-page';

type Params = Promise<{ slug: string }>;

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const sold = await soldGame((await params).slug);
  if (!sold) return {};
  const { slug, title, pitch } = sold.game;
  return sharedPageMetadata({
    title,
    description: pitch,
    path: gamePath(slug),
    picture: { path: gamePreviewPath(slug), alt: title },
  });
}

/**
 * `/games/<slug>` (T10, design 7.3), for ever: the slug is permanent and the name is only what the
 * page says, so a renamed game keeps every link in every old video (P13).
 */
export default async function GameRoute({ params }: { params: Params }) {
  const sold = await soldGame((await params).slug);
  if (!sold) notFound();
  return <GamePage game={sold.game} terms={sold.terms} links={storeLinks} />;
}
