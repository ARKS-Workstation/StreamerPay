import { isPreLaunch, liveSellers } from '@sp/db';
import { gamePath, gamePreviewPath, storeLinks } from '@sp/domain';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';

import { botCheckWidget } from '../../../../lib/bot-check';
import { pageCode } from '../../../../lib/creator-code';
import { webSql } from '../../../../lib/db';
import { sharedPageMetadata } from '../../../../lib/metadata';
import { offerTo } from '../../../../lib/sales';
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
  const { game, terms } = sold;
  const [from, search] = await Promise.all([headers(), searchParams]);
  const [code, offer, live] = await Promise.all([
    pageCode(from, search),
    isPreLaunch(game) ? null : offerTo(from, game.slug),
    game.status === 'retired' ? [] : liveSellers(webSql(), game.slug),
  ]);
  return (
    <GamePage
      game={game}
      terms={terms}
      code={code}
      offer={offer}
      live={live}
      notify={{ botCheck: botCheckWidget(), again: search[NOTIFY_PARAM] === NOTIFY_AGAIN }}
      links={storeLinks}
    />
  );
}
