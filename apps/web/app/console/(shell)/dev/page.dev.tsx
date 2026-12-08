import { LayoutPreview } from '../../../../dev-preview/layout-preview';

/** The console layout around a sample page (development only; design 12.7). */
export default function ConsoleLayoutPreview({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  return <LayoutPreview name="Console" searchParams={searchParams} />;
}
