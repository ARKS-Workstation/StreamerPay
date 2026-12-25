import type { Metadata } from 'next';
import { notFound } from 'next/navigation';

import { HelpPageView } from '../../../../help-ui/help-page';
import { helpPage, helpPath } from '../../../../lib/help';

type Params = Promise<{ page: string }>;

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const page = helpPage((await params).page);
  if (!page) return {};
  return {
    title: `${page.title} · Help · StreamerPay`,
    description: page.summary,
    alternates: { canonical: helpPath(page.name) },
  };
}

/** `/help/<page>` (plan 14.1): one page of `content/help`. */
export default async function HelpPageRoute({ params }: { params: Params }) {
  const page = helpPage((await params).page);
  if (!page) notFound();
  return <HelpPageView page={page} />;
}
