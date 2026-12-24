import { gamePath, gamePreviewPath, storeLinks } from '@sp/domain';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';

import { botCheckWidget } from '../../../../lib/bot-check';
import { pageCode } from '../../../../lib/creator-code';
import { sharedPageMetadata } from '../../../../lib/metadata';
import { soldGame } from '../../../../lib/store';
import { GamePage } from '../../../../storefront/game-page';
import { NOTIFY_AGAIN, NOTIFY_PARAM } from '../../../../storefront/notify-me';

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
 * page says, so a renamed game keeps every link in every old video (P13). With `?code=` it is a
 * streamer's link: the proxy has applied the code by the time this renders (6.1 step 1).
 */
export default async function GameRoute({
  params,
  searchParams,
}: {
  params: Params;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const sold = await soldGame((await params).slug);
  if (!sold) notFound();
  const search = await searchParams;
  return (
    <GamePage
      game={sold.game}
      terms={sold.terms}
      code={await pageCode(await headers(), search)}
      notify={{ botCheck: botCheckWidget(), again: search[NOTIFY_PARAM] === NOTIFY_AGAIN }}
      links={storeLinks}
    />
  );
}
