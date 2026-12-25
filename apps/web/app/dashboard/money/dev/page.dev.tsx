import styles from '../../../../dashboard-ui/dashboard.module.css';
import { MoneySkeleton } from '../../../../dashboard-ui/money-skeleton';

/**
 * The Money page while the books are being read, and with `?fail` when they cannot be (development
 * only): neither state lasts long enough on the real page to look at.
 */
export default async function MoneyStatesPreview({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  if ((await searchParams).fail !== undefined) {
    throw new Error('The books could not be read, on purpose (?fail).');
  }
  return (
    <div className={styles.page}>
      <h1 className="t-h2">Money</h1>
      <MoneySkeleton />
    </div>
  );
}
