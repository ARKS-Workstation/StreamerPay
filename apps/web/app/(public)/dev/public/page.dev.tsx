import { LayoutPreview } from '../../../../dev-preview/layout-preview';

/** The public layout around a sample page (development only; design 12.7). */
export default function PublicLayoutPreview({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  return <LayoutPreview name="Public" searchParams={searchParams} />;
}
