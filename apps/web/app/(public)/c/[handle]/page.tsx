import { terms } from '@sp/config';
import { creatorPageStream, creatorPageVideos, listStoreGames } from '@sp/db';
import {
  creatorPagePath,
  creatorPreviewPath,
  readTrackingTag,
  storeLinks,
  TAG_PARAM,
} from '@sp/domain';
import { formatShare } from '@sp/emails';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';

import { currentCode, readingCreator } from '../../../../lib/creator-code';
import { codeOnPage, creatorAt } from '../../../../lib/creator-page';
import { webSql } from '../../../../lib/db';
import { oneParam } from '../../../../lib/join';
import { playerUrl } from '../../../../lib/live-player';
import { sharedPageMetadata } from '../../../../lib/metadata';
import { readerDateContext } from '../../../../lib/reader';
import { CreatorPage } from '../../../../storefront/creator-page';

type Params = Promise<{ handle: string }>;

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const creator = await creatorAt((await params).handle);
  if (!creator) return {};
  const { handle, name, code } = creator;
  const off = `${formatShare(terms.code_discount_bps)} off`;
  return sharedPageMetadata({
    title: name,
    // As our chat bot says it (design 8.6): whoever sees the link in a chat reads both halves.
    description: `Use code ${code} for ${off} any of our games. ${name} earns a commission.`,
    path: creatorPagePath(handle),
    picture: { path: creatorPreviewPath(handle), alt: `${name}: code ${code}, ${off}` },
  });
}

/**
 * `/c/<handle>` (plan 9.9, T41, design 7.3): a streamer's own page. Opening it is following their
 * link, so the proxy has applied their code by the time this renders (6.1 step 1), unless another
 * streamer's came first (T11). A streamer who is suspended, has closed their account or has not
 * agreed to the terms has no page, and neither has one whose page a founder has taken down
 * (Creator Terms 24.5).
 */
export default async function CreatorRoute({
  params,
  searchParams,
}: {
  params: Params;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const creator = await creatorAt((await params).handle);
  if (!creator) notFound();
  const sql = webSql();
  const from = await headers();
  const [games, current, reader, search, stream, videos, dates] = await Promise.all([
    listStoreGames(sql),
    currentCode(from),
    readingCreator(from),
    searchParams,
    creatorPageStream(sql, creator.handle),
    creatorPageVideos(sql, creator.creatorId),
    readerDateContext(),
  ]);
  return (
    <CreatorPage
      creator={creator}
      games={games}
      code={codeOnPage(creator, current, reader)}
      tag={readTrackingTag(oneParam(search[TAG_PARAM]))}
      links={storeLinks}
      stream={stream && { ...stream, player: playerUrl(stream.login) }}
      videos={videos}
      dates={dates}
    />
  );
}
