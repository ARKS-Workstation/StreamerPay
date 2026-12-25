import type { Alert, Alerter } from '@sp/db';

/**
 * Raises each alert that holds now, and closes the incidents under `prefixes` that hold no longer:
 * for a job that looks at the same things on every run. One that could not be told to the founders
 * fails the run, once the others are through, and the next run tries it again.
 */
export async function keepAlerts(
  alerter: Alerter,
  prefixes: readonly string[],
  alerts: readonly Alert[],
): Promise<{ raised: string[]; told: string[]; cleared: string[] }> {
  const raised: string[] = [];
  const told: string[] = [];
  const cleared: string[] = [];
  const failures: unknown[] = [];
  for (const alert of alerts) {
    try {
      const { notified } = await alerter.raise(alert);
      raised.push(alert.key);
      if (notified) told.push(alert.key);
    } catch (error) {
      failures.push(error);
    }
  }
  const holding = new Set(alerts.map(({ key }) => key));
  for (const { key } of await alerter.open(prefixes)) {
    if (holding.has(key)) continue;
    try {
      if (await alerter.clear(key)) cleared.push(key);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, 'an alert could not be raised');
  return { raised, told, cleared };
}
