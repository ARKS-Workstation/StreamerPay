import { LayoutPreview } from '../../../dev-preview/layout-preview';

/** The dashboard layout around a sample page (development only; design 12.7). */
export default function DashboardLayoutPreview({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  return <LayoutPreview name="Dashboard" searchParams={searchParams} />;
}
